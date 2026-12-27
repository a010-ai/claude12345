const { onSchedule } = require('firebase-functions/v2/scheduler');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const { logger } = require('firebase-functions');
const admin = require('firebase-admin');
const AdmZip = require('adm-zip');
const { XMLParser } = require('fast-xml-parser');
const cheerio = require('cheerio');
const iconv = require('iconv-lite');

admin.initializeApp();

const DART_API_KEY = defineSecret('DART_API_KEY');
const KRX_API_KEY = defineSecret('KRX_API_KEY');
const FSC_FINSTAT_API_KEY = defineSecret('FSC_FINSTAT_API_KEY');
const REGION = 'asia-northeast3';
const CORP_CODE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7일마다 갱신

function fmtYYYYMMDD(d) {
  const y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, '0'), day = String(d.getDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}
function fmtDash(yyyymmdd) {
  const s = String(yyyymmdd);
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
}
function classifyLevel(reportNm) {
  const name = reportNm || '';
  const alertKeywords = ['부도', '파산', '회생절차', '상장폐지', '감사의견거절', '감사의견 거절', '자본잠식'];
  const warnKeywords = ['유상증자', '무상증자', '전환사채', '신주인수권부사채', '교환사채', '차입금', '소송', '영업정지', '계약해지', '타법인 주식 및 출자증권 양수'];
  if (alertKeywords.some(k => name.includes(k))) return 'alert';
  if (warnKeywords.some(k => name.includes(k))) return 'warn';
  return 'info';
}
const NEWS_NEG_KEYWORDS = [
  '감사의견', '한정', '의견거절', '부적정', '계속기업', '회계처리', '외부감사',
  '횡령', '배임', '압수수색', '검찰', '금감원', '공정위', '수사', '소송',
  '영업정지', '공장', '화재', '리콜', '생산중단', '노조', '파업',
];
const NEWS_IMPORTANT_KEYWORDS = [
  '유상증자', 'CB', 'BW', 'RCPS', '전환사채', '신주', '자금조달', 'M&A',
  '매각', '인수', 'IPO', '상장', 'Pre-IPO', 'FI', 'SI',
];
// 부정 신호(사고·수사 등)를 자금조달·M&A 같은 중요 신호보다 우선 표시한다.
function classifyNewsSentiment(title) {
  const t = title || '';
  if (NEWS_NEG_KEYWORDS.some(k => t.includes(k))) return 'neg';
  if (NEWS_IMPORTANT_KEYWORDS.some(k => t.includes(k))) return 'imp';
  return 'neu';
}

// DART가 제공하는 전체 corp_code.xml(zip)을 내려받아 종목코드→고유번호 매핑을 만든다.
// 종목코드가 없는(비상장) 관심기업도 DART에 등록돼 있을 수 있어, 회사명이 정확히 일치하는
// 항목만 골라 byName 맵도 함께 만든다 (전체를 담으면 Firestore 문서 1MB 한도를 넘는다).
async function fetchCorpCodeMap(apiKey, targetNames) {
  const res = await fetch(`https://opendart.fss.or.kr/api/corpCode.xml?crtfc_key=${apiKey}`);
  if (!res.ok) throw new Error('corpCode.xml 다운로드 실패: ' + res.status);
  const buf = Buffer.from(await res.arrayBuffer());
  const zip = new AdmZip(buf);
  const entry = zip.getEntries()[0];
  const xml = entry.getData().toString('utf8');
  // parseTagValue:false — 기본값이면 "00126380" 같은 선행 0 코드가 숫자로 오인되어 잘려나간다.
  const parsed = new XMLParser({ parseTagValue: false }).parse(xml);
  const list = parsed?.result?.list || [];
  const arr = Array.isArray(list) ? list : [list];
  const nameSet = new Set((targetNames || []).map(n => (n || '').trim()).filter(Boolean));
  const byStock = {};
  const byName = {};
  for (const item of arr) {
    const stockCode = String(item.stock_code || '').trim();
    const corpCode = String(item.corp_code || '').trim();
    const corpName = String(item.corp_name || '').trim();
    if (stockCode && corpCode) byStock[stockCode] = corpCode;
    if (corpCode && nameSet.has(corpName)) byName[corpName] = corpCode;
  }
  return { byStock, byName };
}

async function getCorpCodeMap(db, apiKey, targetNames) {
  const cacheRef = db.collection('system').doc('dartCorpCodes');
  const cacheSnap = await cacheRef.get();
  const need = [...new Set((targetNames || []).map(n => (n || '').trim()).filter(Boolean))];
  if (cacheSnap.exists) {
    const cd = cacheSnap.data();
    const updatedAtMs = cd.updatedAt?.toMillis ? cd.updatedAt.toMillis() : 0;
    const fresh = Date.now() - updatedAtMs < CORP_CODE_MAX_AGE_MS;
    // byName에 이름이 없는 게 "DART에 없음"인지 "캐시 만들 때 아직 몰랐던 회사"인지 구분하기 위해
    // 캐시를 만들 때 조회 대상으로 삼았던 이름 목록(namesCovered)을 같이 저장해 둔다.
    const namesCovered = new Set(cd.namesCovered || []);
    const allCovered = need.every(n => namesCovered.has(n));
    if (cd.byStock && fresh && allCovered) {
      return { byStock: cd.byStock, byName: cd.byName || {} };
    }
  }
  const map = await fetchCorpCodeMap(apiKey, need);
  await cacheRef.set({
    byStock: map.byStock,
    byName: map.byName,
    namesCovered: need,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  return map;
}

// 등록된 상장 관심기업 각각에 대해 최근 공시를 조회하고, 새 공시만 disc 배열 앞에 추가한다.
async function performDartCheck(apiKey) {
  const db = admin.firestore();
  const docRef = db.collection('watchlist').doc('shared');
  const snap = await docRef.get();
  if (!snap.exists) return { checked: 0, added: 0 };

  const data = snap.data();
  const companies = data.companies || [];
  // 종목코드가 있으면 코드로, 없으면(비상장) 회사명이 DART에 정확히 일치하는지로 시도한다.
  const targets = companies.filter(c => c.code || c.name);
  if (!targets.length) return { checked: 0, added: 0 };

  const corpCodeMap = await getCorpCodeMap(db, apiKey, targets.map(c => c.name));

  const end = fmtYYYYMMDD(new Date());
  // 2026-12-27: 예전에는 기존 공시가 있으면 최근 24시간만 조회해서, 며칠 이상 실행하지 않으면 그 사이 공시가 빠졌다.
  // 이제 항상 최근 90일을 조회하고 rcpNo로 중복을 걸러낸다.
  const recentBegin = fmtYYYYMMDD(new Date(Date.now() - 90 * 24 * 60 * 60 * 1000));
  const backfillBegin = recentBegin;

  let addedTotal = 0;
  let newsAddedTotal = 0;
  let changed = false;
  for (const c of targets) {
    const corpCode = c.code ? corpCodeMap.byStock[c.code] : corpCodeMap.byName[(c.name || '').trim()];
    if (!corpCode) { logger.info('corp_code 매핑 없음', c.name, c.code || '(종목코드 없음)'); continue; }

    // 실제 DART 공시를 한 번도 받아온 적 없는 기업(=기존 disc가 데모/샘플 데이터)은
    // 최근 90일치를 한 번에 조회해 데모 데이터를 실제 데이터로 교체한다.
    const hasRealData = (c.disc || []).some(d => d.rcpNo);
    const bgn_de = hasRealData ? recentBegin : backfillBegin;

    const url = `https://opendart.fss.or.kr/api/list.json?crtfc_key=${apiKey}&corp_code=${corpCode}&bgn_de=${bgn_de}&end_de=${end}&page_count=100`;
    let json;
    try {
      const res = await fetch(url);
      json = await res.json();
    } catch (e) {
      logger.error('DART list.json 호출 실패', c.name, e);
      continue;
    }
    if (json.status !== '000' && json.status !== '013') { logger.error('DART API 오류', c.name, json.status, json.message); continue; }
    const list = Array.isArray(json.list) ? json.list : [];

    const mapped = list.map(it => ({
      date: fmtDash(it.rcept_dt),
      type: it.report_nm,
      title: it.report_nm,
      lv: classifyLevel(it.report_nm),
      rcpNo: it.rcept_no,
      url: `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${it.rcept_no}`
    })).sort((a, b) => b.date.localeCompare(a.date));

    if (!hasRealData) {
      c.disc = mapped.slice(0, 50);
      addedTotal += mapped.length;
      changed = true;
      logger.info('DART 백필 완료', c.name, mapped.length + '건');
    } else {
      const existing = new Set((c.disc || []).map(d => d.rcpNo).filter(Boolean));
      const newItems = mapped.filter(it => !existing.has(it.rcpNo));
      if (newItems.length) {
        c.disc = [...newItems, ...(c.disc || [])].slice(0, 50);
        addedTotal += newItems.length;
        changed = true;
        logger.info('DART 신규 공시', c.name, newItems.length + '건');
      }
    }

    // 네이버 증권 종목뉴스도 함께 갱신한다 (종목코드가 있는 상장기업만 가능).
    const news = c.code ? await fetchNaverNews(c.code) : [];
    if (news.length) {
      const existingNews = new Set((c.news || []).map(n => n.nid).filter(Boolean));
      const newNews = news.filter(n => !existingNews.has(n.nid));
      if (newNews.length) {
        c.news = [...newNews, ...(c.news || [])].slice(0, 30);
        newsAddedTotal += newNews.length;
        changed = true;
        logger.info('네이버 뉴스 신규', c.name, newNews.length + '건');
      }
    }

    // 코스피/코스닥 등 시장 구분도 함께 갱신한다.
    if (c.code) {
      const market = await fetchNaverMarket(c.code);
      if (market && market !== c.market) {
        c.market = market;
        changed = true;
      }
    }
  }

  if (changed) {
    await docRef.set({ companies, updatedAt: Date.now() }, { merge: true });
  }
  logger.info('performDartCheck 완료', { checked: targets.length, added: addedTotal, newsAdded: newsAddedTotal });
  return { checked: targets.length, added: addedTotal, newsAdded: newsAddedTotal };
}

// 공공데이터포털(data.go.kr) 금융위원회_주식시세정보 API로 상장 관심기업의 전일종가를 갱신한다.
// 주말·공휴일에는 당일 시세가 없으므로 최근 10일 범위에서 가장 최근 거래일 데이터를 사용한다.
async function performPriceUpdate(krxApiKey) {
  const db = admin.firestore();
  const docRef = db.collection('watchlist').doc('shared');
  const snap = await docRef.get();
  if (!snap.exists) return { checked: 0, updated: 0 };

  const data = snap.data();
  const companies = data.companies || [];
  const targets = companies.filter(c => c.listed && c.code);
  if (!targets.length) return { checked: 0, updated: 0 };

  // 2026-12-27: 공공데이터포털 주식시세 API(GetStockSecuritiesInfoService)가
  // "해당 오픈API 서비스가 없거나 폐기됨"(코드 12)을 돌려줘서 네이버 증권 일별 시세로 교체했다.
  // krxApiKey 인자는 호출부 호환을 위해 남겨 둔다.
  let updated = 0;
  const dates = [];
  for (const c of targets) {
    if (c.archived) continue; // 전량 매도(이력) 종목은 갱신하지 않음
    let rows;
    try {
      const res = await fetch(`https://m.stock.naver.com/api/stock/${encodeURIComponent(c.code)}/price?pageSize=5&page=1`, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36' },
      });
      if (!res.ok) { logger.error('네이버 시세 조회 실패', c.name, res.status); continue; }
      rows = await res.json();
    } catch (e) {
      logger.error('네이버 시세 조회 실패', c.name, e);
      continue;
    }
    if (!Array.isArray(rows) || !rows.length) { logger.info('네이버 시세 없음', c.name, c.code); continue; }
    const latest = rows.reduce((a, b) => (String(b.localTradedAt) > String(a.localTradedAt) ? b : a));
    const priceDate = String(latest.localTradedAt || '').slice(0, 10);
    const clpr = Number(String(latest.closePrice || '').replace(/,/g, ''));
    if (!clpr || !/^\d{4}-\d{2}-\d{2}$/.test(priceDate)) continue;
    if (c.prevClose === clpr && c.priceDate === priceDate) continue;

    c.prevClose = clpr;
    c.priceDate = priceDate;
    updated++;
    dates.push({ name: c.name, priceDate, close: clpr });
    logger.info('전일종가 갱신', c.name, priceDate, clpr);
  }

  if (updated > 0) {
    await docRef.set({ companies, updatedAt: Date.now() }, { merge: true });
  }
  logger.info('performPriceUpdate 완료', { checked: targets.length, updated });
  return { checked: targets.length, updated, dates };
}

// 2026-08-06: 토큰/API 사용량 절감을 위해 매일 08:00 자동 실행을 임시 중단.
// performDartCheck/performPriceUpdate 로직과 수동 트리거(runDartCheckNow)는 그대로 유지.
// 재개하려면 아래 exports.dailyDartCheck 블록의 주석을 해제하고 다시 배포하면 된다.
/*
exports.dailyDartCheck = onSchedule(
  {
    schedule: 'every day 08:00',
    timeZone: 'Asia/Seoul',
    region: REGION,
    secrets: [DART_API_KEY, KRX_API_KEY],
    memory: '512MiB',
    timeoutSeconds: 300,
  },
  async () => {
    const discResult = await performDartCheck(DART_API_KEY.value().trim());
    const priceResult = await performPriceUpdate(KRX_API_KEY.value().trim());
    logger.info('dailyDartCheck 완료', { discResult, priceResult });
  }
);
*/

// 로그인한 사용자가 화면에서 "지금 확인"을 눌렀을 때 즉시 실행되는 수동 트리거 (공시 + 주가 동시 갱신)
exports.runDartCheckNow = onCall(
  {
    secrets: [DART_API_KEY, KRX_API_KEY],
    region: REGION,
    memory: '512MiB',
    timeoutSeconds: 300,
  },
  async (request) => {
    // 로그인한 사용자(어떤 계정이든)만 호출 가능
    if (!request.auth) throw new HttpsError('unauthenticated', '로그인이 필요합니다.');
    const backupId = await backupShared('runDartCheckNow');
    const discResult = await performDartCheck(DART_API_KEY.value().trim());
    const priceResult = await performPriceUpdate(KRX_API_KEY.value().trim());
    // 화면 왼쪽 위 "최근 갱신" 표시에 쓰는 시각 (화면 저장은 merge라 지워지지 않음)
    const lastRefreshAt = Date.now();
    await admin.firestore().collection('watchlist').doc('shared').set({ lastRefreshAt }, { merge: true });
    return { ...discResult, priceUpdated: priceResult.updated, priceDates: priceResult.dates || [], backupId, lastRefreshAt };
  }
);

// 금융위원회_기업 재무정보(공공데이터포털) — 법인등록번호+사업연도로 요약재무제표/재무상태표/손익계산서 조회
function pickField(obj, candidates, fallback) {
  for (const k of candidates) {
    if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') return obj[k];
  }
  return fallback;
}
function formatAmt(v) {
  if (v === '' || v == null) return '-';
  const n = Number(String(v).replace(/,/g, ''));
  if (Number.isNaN(n)) return String(v);
  const eok = n / 100000000; // 원 단위 금액을 억원 단위로 환산
  return eok.toLocaleString('ko-KR', { maximumFractionDigits: 1 }) + '억원';
}
async function fetchFscOperation(op, apiKey, crno, bizYear) {
  const qs = new URLSearchParams({
    serviceKey: apiKey,
    resultType: 'json',
    crno: String(crno).replace(/\D/g, ''), // 대시·공백 등 숫자가 아닌 문자는 API가 거부하므로 제거
    bizYear: String(bizYear).trim(),
    numOfRows: '100',
    pageNo: '1',
  });
  const url = `https://apis.data.go.kr/1160100/service/GetFinaStatInfoService_V2/${op}?${qs}`;
  let json;
  try {
    const res = await fetch(url);
    json = await res.json();
  } catch (e) {
    logger.error('FSC API 호출 실패', op, e);
    return { ok: false, items: [] };
  }
  const header = json?.response?.header;
  if (!header || header.resultCode !== '00') {
    logger.error('FSC API 오류', op, header?.resultCode, header?.resultMsg);
    return { ok: false, items: [] };
  }
  let items = json?.response?.body?.items?.item || [];
  if (!Array.isArray(items)) items = items ? [items] : [];
  return { ok: true, items };
}

// DART 전체 재무제표(fnlttSinglAcntAll) — 종목코드가 있는(=corp_code를 아는) 기업의 1차 조회 경로.
// 연결(CFS) 우선, 없으면 별도(OFS)로 폴백한다.
async function fetchDartFinancials(dartApiKey, corpCode, bizYear) {
  // 사업보고서(연간)에 아직 없으면 3분기·반기·1분기보고서 순으로 폴백해 최대한 최신 데이터를 찾는다.
  const reprtCodes = ['11011', '11014', '11012', '11013'];
  for (const reprt_code of reprtCodes) {
    for (const fs_div of ['CFS', 'OFS']) {
      const qs = new URLSearchParams({
        crtfc_key: dartApiKey,
        corp_code: corpCode,
        bsns_year: String(bizYear).trim(),
        reprt_code,
        fs_div,
      });
      let json;
      try {
        const res = await fetch(`https://opendart.fss.or.kr/api/fnlttSinglAcntAll.json?${qs}`);
        json = await res.json();
      } catch (e) {
        logger.error('DART 재무제표 호출 실패', corpCode, reprt_code, fs_div, e);
        continue;
      }
      logger.info('DART 재무제표 시도', { corpCode, bizYear, reprt_code, fs_div, status: json.status, message: json.message, listLen: Array.isArray(json.list) ? json.list.length : null });
      if (json.status === '000' && Array.isArray(json.list) && json.list.length) {
        return { items: json.list, fsDiv: fs_div, reprtCode: reprt_code };
      }
    }
  }
  return { items: [], fsDiv: null };
}
// 증권사 등 일부 회사는 계정명 자체에 "I. 영업수익" 처럼 로마자 번호를 붙여서 공시한다.
const ROMAN_PREFIX_RE = /^([IVXLCDM]+)\.\s*(.+)$/;
function romanToInt(s) {
  const map = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
  let total = 0;
  for (let i = 0; i < s.length; i++) {
    const cur = map[s[i]], next = map[s[i + 1]];
    if (next && cur < next) total -= cur; else total += cur;
  }
  return total;
}
function findDartAccount(items, sjDivs, nameCandidates) {
  const divs = Array.isArray(sjDivs) ? sjDivs : [sjDivs];
  const pool = items.filter(it => divs.includes(it.sj_div));
  for (const name of nameCandidates) {
    // 정확히 일치, 또는 로마자 번호를 뗀 나머지가 정확히 일치하는 항목을 최우선으로 본다.
    // ("기타영업수익"처럼 이름에 우연히 같은 글자가 포함된 하위 세부항목을 잘못 집는 걸 막기 위함.)
    const exact = pool.find(it => it.account_nm === name);
    if (exact) return exact;
    const romanExact = pool.find(it => { const m = it.account_nm && it.account_nm.match(ROMAN_PREFIX_RE); return m && m[2].trim() === name; });
    if (romanExact) return romanExact;
  }
  for (const name of nameCandidates) {
    const hit = pool.find(it => it.account_nm && it.account_nm.includes(name));
    if (hit) return hit;
  }
  return null;
}
function numOf(v) {
  if (v === '' || v == null) return NaN;
  return Number(String(v).replace(/,/g, ''));
}
function pct(numerator, denominator) {
  if (numerator == null || denominator == null || Number.isNaN(numerator) || Number.isNaN(denominator) || denominator === 0) return '-';
  return (numerator / denominator * 100).toFixed(1) + '%';
}
function pctNum(numerator, denominator) {
  if (numerator == null || denominator == null || Number.isNaN(numerator) || Number.isNaN(denominator) || denominator === 0) return null;
  return numerator / denominator * 100;
}
// 금액 지표: 전기 대비 상대 증감률(%). 비율 지표: 전기 대비 %p 차이.
function deltaPct(thisN, prevN) {
  if (thisN == null || prevN == null || Number.isNaN(thisN) || Number.isNaN(prevN) || prevN === 0) return null;
  return Math.round((thisN - prevN) / Math.abs(prevN) * 1000) / 10;
}
function deltaPp(thisPct, prevPct) {
  if (thisPct == null || prevPct == null) return null;
  return Math.round((thisPct - prevPct) * 10) / 10;
}
// 자산총계 → 자산 세부과목 → 부채총계 → 부채 세부과목 → 자본총계 → 자본 세부과목 순으로 고정 표기한다.
const BS_KEY_ACCOUNTS = ['자산총계', '유동자산', '비유동자산', '부채총계', '유동부채', '비유동부채', '자본총계', '자본금', '이익잉여금'];
// 일반 기업: 매출액 → 매출원가 → 매출총이익 → 판매비와관리비 → 영업이익 → 기타수익 → 기타비용 →
// 지분법이익 → 금융수익 → 금융비용 → 법인세비용차감전순이익 → 법인세비용 → 당기순이익 순으로 고정 표기한다.
// (DART 응답의 실제 배열/ord 순서는 회사마다 달라 신뢰할 수 없어, 아래 나열 순서로 직접 정렬한다.)
const IS_KEY_ACCOUNTS_GENERAL = [
  '매출액', '수익(매출액)', '매출원가', '매출총이익', '판매비와관리비', '영업이익',
  '기타수익', '기타비용', '지분법이익', '지분법손익',
  '영업외수익', '영업외비용',
  '금융수익', '금융비용',
  '법인세비용차감전순이익', '법인세비용', '당기순이익',
];
// 증권사·은행 등 금융업(매출액 대신 영업수익/영업비용 구조를 쓰는 회사)용 순서.
// 회사마다 실제 계정명이 꽤 달라서(예: 어떤 증권사는 "영업수익/영업비용", 다른 증권사는 "순영업손익"과
// "보통주 당기순이익"/"지배기업소유주지분순이익") 흔히 쓰이는 표현을 최대한 같이 넣어둔다.
const IS_KEY_ACCOUNTS_FINANCIAL = [
  '영업수익', '영업비용', '순영업손익',
  '영업이익', '영업이익(손실)',
  '영업외손익', '영업외수익', '영업외비용',
  '법인세비용차감전순이익', '법인세비용차감전순이익(손실)',
  '법인세비용', '법인세비용(수익)',
  '계속영업이익', '계속영업이익(손실)',
  '중단영업이익', '중단영업이익(손실)',
  '당기순이익', '당기순이익(손실)',
  '지배기업소유주지분순이익', '보통주 당기순이익', '비지배지분순이익',
  '총포괄손익', '총포괄이익(손실)',
];
function isFinancialIS(items) {
  const has = k => items.some(it => it.account_nm && it.account_nm.includes(k));
  const hasRevenueTerm = has('영업수익') || has('순영업손익') || has('수수료수익') || has('순수수료손익');
  return hasRevenueTerm && !has('매출액') && !has('매출원가');
}
// 세부 계정과목이 너무 많으므로 총계·주요과목만 남기고, 위 keywords 배열 순서대로 정렬한다(DART의 ord는 쓰지 않음).
// "기타영업수익"처럼 세부항목 이름에 키워드 글자가 우연히 포함되는 걸 막기 위해 정확히 일치하는 계정만 사용한다.
// 손익계산서(IS)와 포괄손익계산서(CIS)에 "당기순이익" 등 같은 항목이 중복으로 잡히는 경우가 있어,
// 같은 키워드(개념)당 항목 하나만 남기고 IS를 CIS보다 우선한다.
function filterKeyAccounts(items, keywords) {
  const rankOf = it => keywords.findIndex(k => it.account_nm === k);
  const byRank = new Map();
  for (const it of items) {
    const r = rankOf(it);
    if (r === -1) continue;
    const existing = byRank.get(r);
    if (!existing || (existing.sj_div === 'CIS' && it.sj_div !== 'CIS')) byRank.set(r, it);
  }
  return [...byRank.values()].sort((a, b) => rankOf(a) - rankOf(b));
}
function applyDartFinancials(c, items, bizYear) {
  const sale = findDartAccount(items, ['IS', 'CIS'], ['매출액', '수익(매출액)', '영업수익', '순영업손익']);
  const opProfit = findDartAccount(items, ['IS', 'CIS'], ['영업이익', '영업이익(손실)']);
  const netProfit = findDartAccount(items, ['IS', 'CIS'], ['당기순이익', '당기순이익(손실)', '지배기업소유주지분순이익', '보통주 당기순이익']);
  const totalAssets = findDartAccount(items, 'BS', ['자산총계']);
  const totalDebt = findDartAccount(items, 'BS', ['부채총계']);
  const totalEquity = findDartAccount(items, 'BS', ['자본총계']);
  const currentAssets = findDartAccount(items, 'BS', ['유동자산']);
  const currentDebt = findDartAccount(items, 'BS', ['유동부채']);
  const inventory = findDartAccount(items, 'BS', ['재고자산']);

  const saleN = numOf(sale?.thstrm_amount), opN = numOf(opProfit?.thstrm_amount), netN = numOf(netProfit?.thstrm_amount);
  const assetN = numOf(totalAssets?.thstrm_amount), debtN = numOf(totalDebt?.thstrm_amount), equityN = numOf(totalEquity?.thstrm_amount);
  const curAssetN = numOf(currentAssets?.thstrm_amount), curDebtN = numOf(currentDebt?.thstrm_amount), invN = numOf(inventory?.thstrm_amount) || 0;

  const saleP = numOf(sale?.frmtrm_amount), opP = numOf(opProfit?.frmtrm_amount), netP = numOf(netProfit?.frmtrm_amount);
  const assetP = numOf(totalAssets?.frmtrm_amount), debtP = numOf(totalDebt?.frmtrm_amount), equityP = numOf(totalEquity?.frmtrm_amount);
  const curAssetP = numOf(currentAssets?.frmtrm_amount), curDebtP = numOf(currentDebt?.frmtrm_amount), invP = numOf(inventory?.frmtrm_amount) || 0;

  const quickN = (!Number.isNaN(curAssetN) && !Number.isNaN(curDebtN)) ? pctNum(curAssetN - invN, curDebtN) : null;
  const quickP = (!Number.isNaN(curAssetP) && !Number.isNaN(curDebtP)) ? pctNum(curAssetP - invP, curDebtP) : null;

  // 계정명은 가능하면 DART 공시서류의 실제 표기(account_nm)를 그대로 쓰고, 매칭이 안 됐을 때만 일반 명칭으로 대체한다.
  // (로마자 번호가 붙어있으면 "I. " 같은 접두어는 표시에서 뗀다.)
  const stripRoman = nm => { const m = nm && nm.match(ROMAN_PREFIX_RE); return m ? m[2].trim() : nm; };
  c.fin = [
    { k: stripRoman(sale?.account_nm) || '매출액', v: formatAmt(sale?.thstrm_amount), d: deltaPct(saleN, saleP) },
    { k: stripRoman(opProfit?.account_nm) || '영업이익', v: formatAmt(opProfit?.thstrm_amount), d: deltaPct(opN, opP) },
    { k: stripRoman(netProfit?.account_nm) || '당기순이익', v: formatAmt(netProfit?.thstrm_amount), d: deltaPct(netN, netP) },
    { k: totalAssets?.account_nm || '총자산', v: formatAmt(totalAssets?.thstrm_amount), d: deltaPct(assetN, assetP) },
    { k: totalDebt?.account_nm || '총부채', v: formatAmt(totalDebt?.thstrm_amount), d: deltaPct(debtN, debtP) },
    { k: '부채비율', v: pct(debtN, equityN), d: deltaPp(pctNum(debtN, equityN), pctNum(debtP, equityP)), inv: true },
    { k: '영업이익률', v: pct(opN, saleN), d: deltaPp(pctNum(opN, saleN), pctNum(opP, saleP)) },
    { k: '순이익률', v: pct(netN, saleN), d: deltaPp(pctNum(netN, saleN), pctNum(netP, saleP)) },
    { k: 'ROE', v: pct(netN, equityN), d: deltaPp(pctNum(netN, equityN), pctNum(netP, equityP)) },
    { k: '당좌비율', v: quickN != null ? quickN.toFixed(1) + '%' : '-', d: deltaPp(quickN, quickP) },
  ];
  const bsItems = filterKeyAccounts(items.filter(it => it.sj_div === 'BS'), BS_KEY_ACCOUNTS);
  const rawIS = items.filter(it => it.sj_div === 'IS' || it.sj_div === 'CIS');

  // 계정명에 로마자 번호("I. 영업수익" 등)가 있는 회사는 그 번호를 그대로 신뢰해 정렬한다.
  // 이게 가장 정확하다 — 회사마다 세부 계정 구성이 달라 키워드 목록으로는 다 못 잡기 때문.
  const romanItems = rawIS
    .map(it => {
      const m = it.account_nm && it.account_nm.match(ROMAN_PREFIX_RE);
      return m ? { ...it, _romanVal: romanToInt(m[1]), account_nm: m[2].trim() } : null;
    })
    .filter(Boolean);

  let isItems;
  if (romanItems.length >= 3) {
    const byRoman = new Map();
    for (const it of romanItems) if (!byRoman.has(it._romanVal)) byRoman.set(it._romanVal, it);
    isItems = [...byRoman.values()].sort((a, b) => a._romanVal - b._romanVal);
  } else {
    const isFin = isFinancialIS(rawIS);
    isItems = filterKeyAccounts(rawIS, isFin ? IS_KEY_ACCOUNTS_FINANCIAL : IS_KEY_ACCOUNTS_GENERAL);
  }
  logger.info('IS 진단', c.name, { romanCount: romanItems.length, isFinancial: isFinancialIS(rawIS), rawAccounts: rawIS.map(it => `${it.sj_div}:${it.account_nm}`), pickedAccounts: isItems.map(it => it.account_nm) });

  c.finBS = bsItems.map(it => ({ account: it.account_nm, thisAmt: formatAmt(it.thstrm_amount), prevAmt: formatAmt(it.frmtrm_amount), d: deltaPct(numOf(it.thstrm_amount), numOf(it.frmtrm_amount)) }));
  c.finIS = isItems.map(it => ({ account: it.account_nm, thisAmt: formatAmt(it.thstrm_amount), prevAmt: formatAmt(it.frmtrm_amount), d: deltaPct(numOf(it.thstrm_amount), numOf(it.frmtrm_amount)) }));
  c.bizYear = bizYear;
  c.finSource = 'dart';
}

// 네이버 증권 (비공식 JSON API) — 상장기업 한정 최종 폴백. data.go.kr(DART/FSC) 모두 실패했을 때만 사용한다.
function formatEokDirect(v) {
  if (v == null || v === '' || v === '-') return '-';
  const n = Number(String(v).replace(/,/g, ''));
  if (Number.isNaN(n)) return String(v);
  return n.toLocaleString('ko-KR', { maximumFractionDigits: 1 }) + '억원'; // 네이버는 이미 억원 단위로 값을 준다
}
async function fetchNaverFinancials(code, bizYear) {
  let json;
  try {
    const res = await fetch(`https://m.stock.naver.com/api/stock/${code}/finance/annual`);
    if (!res.ok) return { found: false };
    json = await res.json();
  } catch (e) {
    logger.error('네이버 재무정보 호출 실패', code, e);
    return { found: false };
  }
  const cols = (json?.financeInfo?.trTitleList || []).filter(c => c.isConsensus !== 'Y');
  const rows = json?.financeInfo?.rowList || [];
  if (!cols.length || !rows.length) return { found: false };

  const targetKey = String(bizYear) + '12';
  const thisCol = cols.find(c => c.key === targetKey) || cols[cols.length - 1];
  const idx = cols.findIndex(c => c.key === thisCol.key);
  const prevCol = idx > 0 ? cols[idx - 1] : null;

  const getVal = (title, key) => {
    if (!key) return null;
    const row = rows.find(r => r.title === title);
    const v = row?.columns?.[key]?.value;
    return (v && v !== '-') ? v : null;
  };
  const num = v => (v == null ? NaN : Number(String(v).replace(/,/g, '')));

  return { found: true, thisCol, prevCol, getVal, num };
}
function applyNaverFinancials(c, naver, bizYear) {
  const { thisCol, prevCol, getVal, num } = naver;
  const thisKey = thisCol.key, prevKey = prevCol?.key;
  const saleN = num(getVal('매출액', thisKey)), saleP = num(getVal('매출액', prevKey));
  const opN = num(getVal('영업이익', thisKey)), opP = num(getVal('영업이익', prevKey));
  const netN = num(getVal('당기순이익', thisKey)), netP = num(getVal('당기순이익', prevKey));
  const opmN = num(getVal('영업이익률', thisKey)), opmP = num(getVal('영업이익률', prevKey));
  const npmN = num(getVal('순이익률', thisKey)), npmP = num(getVal('순이익률', prevKey));
  const roeN = num(getVal('ROE', thisKey)), roeP = num(getVal('ROE', prevKey));
  const drN = num(getVal('부채비율', thisKey)), drP = num(getVal('부채비율', prevKey));
  const qrN = num(getVal('당좌비율', thisKey)), qrP = num(getVal('당좌비율', prevKey));

  c.fin = [
    { k: '매출액', v: formatEokDirect(getVal('매출액', thisKey)), d: deltaPct(saleN, saleP) },
    { k: '영업이익', v: formatEokDirect(getVal('영업이익', thisKey)), d: deltaPct(opN, opP) },
    { k: '당기순이익', v: formatEokDirect(getVal('당기순이익', thisKey)), d: deltaPct(netN, netP) },
    { k: '총자산', v: '-', d: null },
    { k: '총부채', v: '-', d: null },
    { k: '부채비율', v: !Number.isNaN(drN) ? drN.toFixed(1) + '%' : '-', d: deltaPp(drN, drP), inv: true },
    { k: '영업이익률', v: !Number.isNaN(opmN) ? opmN.toFixed(1) + '%' : '-', d: deltaPp(opmN, opmP) },
    { k: '순이익률', v: !Number.isNaN(npmN) ? npmN.toFixed(1) + '%' : '-', d: deltaPp(npmN, npmP) },
    { k: 'ROE', v: !Number.isNaN(roeN) ? roeN.toFixed(1) + '%' : '-', d: deltaPp(roeN, roeP) },
    { k: '당좌비율', v: !Number.isNaN(qrN) ? qrN.toFixed(1) + '%' : '-', d: deltaPp(qrN, qrP) },
  ];
  c.bizYear = bizYear;
  c.finSource = 'naver';
}
async function fetchNaverIndustry(code) {
  try {
    const res = await fetch(`https://finance.naver.com/item/main.naver?code=${code}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36' },
    });
    if (!res.ok) return null;
    const html = await res.text();
    const m = html.match(/업종명\s*:\s*<a[^>]*>([^<]+)/);
    return m ? m[1].trim() : null;
  } catch (e) {
    logger.error('네이버 업종 조회 실패', code, e);
    return null;
  }
}
async function fetchNaverMarket(code) {
  try {
    const res = await fetch(`https://m.stock.naver.com/api/stock/${code}/basic`);
    if (!res.ok) return null;
    const json = await res.json();
    return json?.stockExchangeType?.nameKor || null; // "코스피" | "코스닥" 등
  } catch (e) {
    logger.error('네이버 시장구분 조회 실패', code, e);
    return null;
  }
}

// 네이버 증권 종목뉴스 (finance.naver.com, 비공식 · euc-kr 인코딩 · 정적 HTML 파싱)
// 2026-12-27: finance.naver.com/item/news_news.naver 가 HTTP 410(폐지)을 돌려줘서
// 네이버 증권 모바일 뉴스 API로 교체했다. nid 형식(officeId_articleId)은 예전과 같아 중복 판정이 유지된다.
const decodeEntities = s => String(s || '')
  .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&middot;/g, '·').replace(/&hellip;/g, '…').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
async function fetchNaverNews(code) {
  let groups;
  try {
    const res = await fetch(`https://m.stock.naver.com/api/news/stock/${encodeURIComponent(code)}?pageSize=10&page=1`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36' },
    });
    if (!res.ok) { logger.error('네이버 뉴스 조회 실패', code, res.status); return []; }
    groups = await res.json();
  } catch (e) {
    logger.error('네이버 뉴스 조회 실패', code, e);
    return [];
  }
  if (!Array.isArray(groups)) return [];
  const items = [];
  const seen = new Set();
  groups.forEach(g => (g && Array.isArray(g.items) ? g.items : []).forEach(it => {
    if (!it.officeId || !it.articleId) return;
    const nid = `${it.officeId}_${it.articleId}`;
    if (seen.has(nid)) return;
    seen.add(nid);
    const dt = String(it.datetime || '');
    const title = decodeEntities(it.title).trim();
    items.push({
      title,
      src: it.officeName || '',
      date: dt.length >= 8 ? `${dt.slice(0, 4)}-${dt.slice(4, 6)}-${dt.slice(6, 8)}` : '',
      url: `https://n.news.naver.com/mnews/article/${it.officeId}/${it.articleId}`,
      nid,
      s: classifyNewsSentiment(title),
    });
  }));
  return items;
}

// 갱신 전에 watchlist/shared 전체를 backups 컬렉션에 복사해 둔다 (화면에서는 접근 불가, 관리자 권한 전용).
async function backupShared(reason) {
  const db = admin.firestore();
  const snap = await db.collection('watchlist').doc('shared').get();
  if (!snap.exists) return null;
  const id = `${new Date().toISOString().replace(/[:.]/g, '-')}_${reason}`;
  await db.collection('backups').doc(id).set({ ...snap.data(), backupReason: reason, backupAt: Date.now() });
  logger.info('watchlist/shared 백업', id);
  return id;
}

async function performFinancialsFetch(dartApiKey, fscApiKey, id, crno, bizYear) {
  const db = admin.firestore();
  const docRef = db.collection('watchlist').doc('shared');
  const snap = await docRef.get();
  if (!snap.exists) return { found: false };

  const data = snap.data();
  const companies = data.companies || [];
  const c = companies.find(x => x.id === id);
  if (!c) return { found: false };

  // 1차: 종목코드가 있으면 DART corp_code 매핑을 재사용해 DART 전체 재무제표를 조회한다.
  if (c.code && bizYear) {
    const corpCodeMap = await getCorpCodeMap(db, dartApiKey);
    const corpCode = corpCodeMap.byStock[c.code];
    if (corpCode) {
      const { items } = await fetchDartFinancials(dartApiKey, corpCode, bizYear);
      if (items.length) {
        applyDartFinancials(c, items, bizYear);
        await docRef.set({ companies, updatedAt: Date.now() }, { merge: true });
        logger.info('DART 재무제표 조회 성공', c.name, bizYear);
        return { found: true, source: 'dart' };
      }
      logger.info('DART 재무제표 없음, FSC로 폴백', c.name, bizYear);
    } else {
      logger.info('corp_code 매핑 없음, FSC로 폴백', c.name, c.code);
    }
  }

  // 2차: 법인등록번호가 있으면 금융위원회_기업 재무정보(FSC) API로 조회한다.
  let fscFound = false;
  if (crno) {
    const [summ, bs, is] = await Promise.all([
      fetchFscOperation('getSummFinaStat_V2', fscApiKey, crno, bizYear),
      fetchFscOperation('getBs_V2', fscApiKey, crno, bizYear),
      fetchFscOperation('getIncoStat_V2', fscApiKey, crno, bizYear),
    ]);

    if (summ.items.length || bs.items.length || is.items.length) {
      fscFound = true;
      // 재무상태표/손익계산서는 실응답 필드명이 아직 확인되지 않아 후보 필드명으로 시도한다.
      const nameKeys = ['acitNm', 'acntNm', 'accountNm', 'account_nm'];
      const thisAmtKeys = ['thisTrmAmount', 'thstrmAmount', 'curTrmAmount', 'thisAmt'];
      const prevAmtKeys = ['frmTrmAmount', 'beforeTrmAmount', 'preTrmAmount', 'frmtrmAmount'];
      const mapRow = it => ({
        account: pickField(it, nameKeys, '-'),
        thisAmt: formatAmt(pickField(it, thisAmtKeys, '')),
        prevAmt: formatAmt(pickField(it, prevAmtKeys, '')),
      });
      const rankByName = (nm, keywords) => keywords.findIndex(k => nm && nm.includes(k));
      const bsKeyItems = bs.items
        .filter(it => rankByName(pickField(it, nameKeys, ''), BS_KEY_ACCOUNTS) !== -1)
        .sort((a, b) => rankByName(pickField(a, nameKeys, ''), BS_KEY_ACCOUNTS) - rankByName(pickField(b, nameKeys, ''), BS_KEY_ACCOUNTS));
      const isNamesRaw = is.items.map(it => pickField(it, nameKeys, ''));
      const isKeywordsFsc = (isNamesRaw.some(n => n.includes('영업수익')) && !isNamesRaw.some(n => n.includes('매출액') || n.includes('매출원가'))) ? IS_KEY_ACCOUNTS_FINANCIAL : IS_KEY_ACCOUNTS_GENERAL;
      const isKeyItems = is.items
        .filter(it => rankByName(pickField(it, nameKeys, ''), isKeywordsFsc) !== -1)
        .sort((a, b) => rankByName(pickField(a, nameKeys, ''), isKeywordsFsc) - rankByName(pickField(b, nameKeys, ''), isKeywordsFsc));
      if (bsKeyItems.length) c.finBS = bsKeyItems.map(mapRow);
      if (isKeyItems.length) c.finIS = isKeyItems.map(mapRow);

      if (summ.items.length) {
        const preferred = summ.items.find(it => it.fnclDcd === '110') || summ.items.find(it => it.fnclDcd === '120') || summ.items[0];
        const saleN = numOf(preferred.enpSaleAmt), opN = numOf(preferred.enpBzopPft), netN = numOf(preferred.enpCrtmNpf), equityN = numOf(preferred.enpTcptAmt);
        const debtN2 = numOf(preferred.enpTdbtAmt), assetN2 = numOf(preferred.enpTastAmt);

        // 이 API의 요약재무제표는 전기 수치를 함께 주지 않으므로, 전년도를 한 번 더 조회해 증감률을 계산한다.
        const prevSumm = await fetchFscOperation('getSummFinaStat_V2', fscApiKey, crno, Number(bizYear) - 1);
        const prevPreferred = prevSumm.items.find(it => it.fnclDcd === preferred.fnclDcd) || prevSumm.items[0];
        const saleP = numOf(prevPreferred?.enpSaleAmt), opP = numOf(prevPreferred?.enpBzopPft), netP = numOf(prevPreferred?.enpCrtmNpf);
        const debtP2 = numOf(prevPreferred?.enpTdbtAmt), assetP2 = numOf(prevPreferred?.enpTastAmt), equityP = numOf(prevPreferred?.enpTcptAmt);

        c.fin = [
          { k: '매출액', v: formatAmt(preferred.enpSaleAmt), d: deltaPct(saleN, saleP) },
          { k: '영업이익', v: formatAmt(preferred.enpBzopPft), d: deltaPct(opN, opP) },
          { k: '당기순이익', v: formatAmt(preferred.enpCrtmNpf), d: deltaPct(netN, netP) },
          { k: '총자산', v: formatAmt(preferred.enpTastAmt), d: deltaPct(assetN2, assetP2) },
          { k: '총부채', v: formatAmt(preferred.enpTdbtAmt), d: deltaPct(debtN2, debtP2) },
          { k: '부채비율', v: preferred.fnclDebtRto != null ? Number(preferred.fnclDebtRto).toFixed(1) + '%' : '-', d: deltaPp(pctNum(debtN2, equityN), pctNum(debtP2, equityP)), inv: true },
          { k: '영업이익률', v: pct(opN, saleN), d: deltaPp(pctNum(opN, saleN), pctNum(opP, saleP)) },
          { k: '순이익률', v: pct(netN, saleN), d: deltaPp(pctNum(netN, saleN), pctNum(netP, saleP)) },
          { k: 'ROE', v: pct(netN, equityN), d: deltaPp(pctNum(netN, equityN), pctNum(netP, equityP)) },
          { k: '당좌비율', v: '-', d: null }, // 이 API의 요약재무제표에는 유동자산·유동부채 항목이 없어 산출 불가
        ];
        c.finDcdNm = preferred.fnclDcdNm;
      }
      c.bizYear = bizYear;
      c.crno = crno;
      c.finSource = 'fsc';
    } else {
      logger.info('FSC 재무정보 없음', c.name, bizYear);
    }
  }

  if (fscFound) {
    await docRef.set({ companies, updatedAt: Date.now() }, { merge: true });
    logger.info('FSC 재무정보 조회 성공', c.name, bizYear);
    return { found: true, source: 'fsc' };
  }

  // 3차(상장기업 전용 최종 폴백): DART·FSC 모두 실패하면 네이버 증권에서 요약재무·업종을 가져온다.
  if (c.code) {
    const naver = await fetchNaverFinancials(c.code, bizYear);
    const industry = await fetchNaverIndustry(c.code);
    if (naver.found) applyNaverFinancials(c, naver, bizYear);
    if (industry) c.industry = industry;
    if (naver.found || industry) {
      await docRef.set({ companies, updatedAt: Date.now() }, { merge: true });
      logger.info('네이버 증권 폴백 조회 성공', c.name, { finance: naver.found, industry: !!industry });
      return { found: true, source: 'naver' };
    }
  }

  return { found: false };
}

exports.fetchCompanyFinancials = onCall(
  {
    secrets: [DART_API_KEY, FSC_FINSTAT_API_KEY],
    region: REGION,
    memory: '256MiB',
    timeoutSeconds: 60,
  },
  async (request) => {
    // 로그인한 사용자(어떤 계정이든)만 호출 가능
    if (!request.auth) throw new HttpsError('unauthenticated', '로그인이 필요합니다.');
    const { id, crno, bizYear } = request.data || {};
    if (!id || !bizYear) throw new HttpsError('invalid-argument', 'id, bizYear가 필요합니다.');
    return await performFinancialsFetch(DART_API_KEY.value().trim(), FSC_FINSTAT_API_KEY.value().trim(), id, crno, bizYear);
  }
);

// ---------------------------------------------------------------------------
// 사용자 관리 (사이트 안 "사용자 관리" 화면에서 호출)
// 로그인한 사용자만 호출할 수 있습니다. 계정은 관리자 권한(Admin SDK)으로 만들기 때문에
// 콘솔에서 자체 가입(sign-up)을 꺼 두어도 동작합니다.
// ---------------------------------------------------------------------------
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

exports.listUsers = onCall({ region: REGION, memory: '256MiB', timeoutSeconds: 30, invoker: 'public' }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', '로그인이 필요합니다.');
  const users = [];
  let pageToken;
  do {
    const res = await admin.auth().listUsers(1000, pageToken);
    res.users.forEach(u => users.push({
      uid: u.uid,
      email: u.email || '',
      displayName: u.displayName || '',
      disabled: !!u.disabled,
      createdAt: u.metadata.creationTime || null,
      lastSignIn: u.metadata.lastSignInTime || null,
    }));
    pageToken = res.pageToken;
  } while (pageToken);
  users.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
  return { users };
});

exports.createUser = onCall({ region: REGION, memory: '256MiB', timeoutSeconds: 30, invoker: 'public' }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', '로그인이 필요합니다.');
  const email = String((request.data || {}).email || '').trim().toLowerCase();
  const password = String((request.data || {}).password || '');
  const displayName = String((request.data || {}).displayName || '').trim().slice(0, 40);
  if (!EMAIL_RE.test(email)) throw new HttpsError('invalid-argument', '이메일 형식이 올바르지 않습니다.');
  if (password.length < 8) throw new HttpsError('invalid-argument', '비밀번호는 8자 이상이어야 합니다.');
  try {
    const u = await admin.auth().createUser({ email, password, ...(displayName ? { displayName } : {}) });
    logger.info('user created', { by: request.auth.token.email || request.auth.uid, uid: u.uid });
    return { uid: u.uid, email: u.email };
  } catch (e) {
    if (e.code === 'auth/email-already-exists') throw new HttpsError('already-exists', '이미 등록된 이메일입니다.');
    if (e.code === 'auth/invalid-password') throw new HttpsError('invalid-argument', '비밀번호가 너무 약합니다.');
    logger.error('createUser failed', e);
    throw new HttpsError('internal', '계정을 만들지 못했습니다.');
  }
});
