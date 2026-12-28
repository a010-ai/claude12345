# 저장소 구성

서로 다른 두 사이트가 들어 있습니다.

| 경로 | 사이트 | 배포 |
|---|---|---|
| `index.html` (루트) | IPO 공모주 일임계약 업무 대시보드 | Vercel (`vercel.json`) |
| `watchlist/` | 관심기업모니터링 (사후관리·조기경보) https://ib-asset-project-1649d.web.app/ | Firebase (프로젝트 `ib-asset-project-1649d`) |

**이 저장소는 공개(public)입니다.** 담당자 실명, 보유수량, 투자금액, 토큰·비밀번호, DB 백업 파일은 커밋하지 않습니다.
실제 값은 운영 Firestore에만 있습니다. 커밋 전에 `git diff`에서 실명·수량이 없는지 확인하세요.

# watchlist (관심기업모니터링)

| 경로 | 내용 |
|---|---|
| `watchlist/public/index.html` | 사이트 전체 (빌드 없는 단일 HTML, Firebase JS SDK 10.13.0 compat) |
| `watchlist/functions/` | Cloud Functions 소스 (Node.js 22, 2nd Gen, `asia-northeast3`) |
| `watchlist/firestore.rules` | Firestore 보안 규칙 |
| `watchlist/firebase.json`, `.firebaserc` | 호스팅·함수·규칙 배포 설정 |

`public/index.html`은 2026-12-23에 배포본을 내려받아 복원했고, 함수·규칙은 2026-12-27에 최초 작업 PC의 원본을 옮겨 왔습니다.
이전 내역은 git 기록을 참고하세요.

## 화면
- 화면(`state.view`): `dashboard`(`renderDashboard`), `ews`(`renderEWS`), `criteria`(`renderCriteria`), `company`(`renderCompany`), `users`(`renderUsers`)
- 보고서: 기업별 `openReport`, 유형별 `openTypeReport` (인쇄/PDF 저장)
- 딜 유형(표시 순서): 수익증권_프로젝트, 공모주일임, Direct_프로젝트(구 주식_프로젝트), 기타_프로젝트(구 기타). 옛 이름은 읽을 때 `migrate()`로 변환
- **검토기업_프로젝트**(`REVIEW`): 실제 투자와 무관하게 검토 중인 기업의 주가 확인용.
  기본 '전체'(`typeFilter='all'`), 관심기업 목록 개수, 사이드바 주의 이상·조기경보 개수, 조기경보 센터에서 제외.
  유형 칩 '전체(검토기업 포함)'(`allWithReview`) 또는 '검토기업'을 고르면 보임 (`inTypeFilter`, `isReview`). 주가 갱신 대상에는 포함
- **매도완료**(`typeFilter='sold'`, 기업 필드 `archived`): 전량 매도 종목. 딜 유형은 그대로 두고 '매도완료' 메뉴·칩에서만 보임.
  다른 모든 범위(전체, 검토기업 포함, 유형별), 집계, 조기경보 센터에서 제외
- 등급/기본 스코어: 정상 80, 관찰 64, 주의 52, 경보 36
- 대시보드 상단 **갱신하기** 버튼 → `runDartCheckNow`. 사이드바 로고 칸 오른쪽 아래에 최근 갱신 시각(문서 필드 `lastRefreshAt`, 연.월.일 시:분)
- 사이드바 **사용자 관리**: 계정 목록·추가 (`listUsers`, `createUser`)
- 기업 상세 **투자 정보** 칸: 관리팀, 담당자, 투자자산, 기초세부자산, 투자금액(백만원), 투자일, 펀드 보유(가중평균 단가), 비고. "정보 수정"에서 편집
- 만기가 비어 있으면 "입력 요청"으로 표시 (공모주일임·이력 종목은 "-")

## 업무 규칙 (코드에 반영된 것)
- **손절선 상태**(`stopStatus`): 전일종가 ≤ 손절선이면 이탈, 손절선 대비 10% 이내면 근접, 그 외 여유
- **손절매 유예**: 공모주일임이 락업 중(일임별 매매가능일 `holdings[].tradableDate` 중 가장 이른 날이 오늘 이후)에
  손절선 이하로 떨어지면 매도할 수 없으므로 "이탈" 대신 "손절매 유예"로 표시하고,
  "락업 해제(날짜) 후 손절매 규정 해당 여부 확인 필요"를 안내 (`lockupUntil`, `deferNote`). 등급은 자동으로 바꾸지 않음
- **다음 점검일**: 매도완료를 뺀 모든 종목은 저장값과 상관없이 항상 익영업일(`nextCheckOf` → `nextWeekday`, 주말만 제외·공휴일 미반영)
- 공모주는 그 자체가 기초자산: 기초세부자산(`invest.subAsset`)은 투자자산과 같게(보통주) 둠. 비어 있으면 화면에서 투자자산을 표시
- 손절 기준: 일임은 공모가 대비 10% 하락. 매도가능증권으로 분류한 건은 취득단가 대비 30% 하락(비고에 기재)
- **수익증권 펀드 기준가**(`fundStatus`): 최근 기준가(`invest.navRecent`)가 취득시 기준가(`invest.navAcq`) 대비 30% 이상 하락하면
  만기 도래 시 "손절매 대상", 만기 전이면 "판단 제외 (만기 미도래)". 손절 기준가 = 취득시 기준가 × 70%, 그 위 10% 이내는 "근접".
  펀드가 담은 주식의 주가 추적은 기준가에 영향을 주므로 더블체크용으로 그대로 표시. 기업 상세 "펀드 기준가" 칸 → "기준가 입력"(`editNavPrompt`)
- 공모주 투자일 = 청약 첫날. 일임 투자금액 = 공모가 × 보유수량(수수료 제외)
- 관리팀(team): 마크·아너스일임은 IB금융2팀, 나머지 일임은 IB금융1팀. 두 팀에 걸치면 `IB금융1팀, IB금융2팀`. 수익증권은 IB금융1·2·3팀
- 일임 보유수량을 적을 때는 기준일(`holdingsDate`)을 함께 기재
- 기준일은 `today()`(사용자 PC 날짜). 날짜를 코드에 고정하지 말 것

## 데이터 (Firestore)
- 문서 하나 `watchlist/shared`: `companies` 배열 + `updatedAt` + `lastRefreshAt`. 화면은 `onSnapshot`으로 동기화
- 화면 `save()`는 `companies` 배열 전체를 `{merge:true}`로 씁니다 (문서의 다른 필드는 유지). 필드 구조를 바꿀 때는 기존 데이터와 호환을 지킬 것
- 기업 필드: id, name, industry, code, type, crno, bizYear, maturity, team, grade, score, change, listed, market,
  acqPrice, prevClose, priceDate, stopLoss, lastCheck, nextCheck, fin[], finSource, finBS[], finIS[], disc[], news[], triggers[], logs[]
- 추가 필드(선택):
  - `archived`: 전량 매도 → "이력" 표시, 손익·조기경보·주가 갱신 제외
  - `holdings[{name,team,manager,qty,lockup,tradableDate}]`, `holdingsDate`: 일임별 보유현황
  - `invest{manager, asset, subAsset, amountM, balanceM, units, fundName, gp, investDate, stopRule, convPrice, putOption, callPeriod, callTerms, note, todo, positions[{item,qty,price}], navAcq, navRecent, navDate}`: 투자 정보
    (amountM·balanceM은 백만원, units는 펀드좌수, nav*는 수익증권 펀드 기준가, stopRule은 비율 숫자(0.3) 또는 글자("예외대상"), todo는 후속 조치)
- 문서 필드 `stopPolicy`: 내부 유가증권 손절매 규정 원문. "기준 안내" 화면 아래에 표시. 내부 자료라 코드·저장소에 쓰지 말고 DB에만 둘 것
  - 기업 단위 `manager`는 화면에서 쓰지 않음 (예전 값이 남아 있을 수 있음)
- 보안 규칙: 로그인한 사용자만 `watchlist/shared` 읽기·쓰기. 그 밖의 문서(`system/*`, `backups/*`)는 화면에서 접근 불가
- 외부인 가입 차단: Firebase 콘솔 > Authentication > 설정 > 사용자 작업의 "만들기(가입) 사용 설정"은 **항상 해제**. 켜면 누구나 가입해 위 규칙을 통과함. 계정은 사이트의 사용자 관리(`createUser`, 관리자 권한)로만 추가

## 서버 함수 (`watchlist/functions/index.js`)
모든 callable은 **로그인한 계정이면 누구나** 호출 가능, 비로그인은 `unauthenticated`.
- `runDartCheckNow()` → `{added, newsAdded, priceUpdated, priceDates[], backupId, lastRefreshAt}`
  - 실행 전 `watchlist/shared`를 `backups/{시각}_runDartCheckNow`에 복사
  - 공시: DART `list.json`, 항상 최근 90일 조회 후 `rcpNo`로 중복 제거
  - 뉴스: 네이버 증권 `m.stock.naver.com/api/news/stock/{code}` (`nid` = officeId_articleId)
  - 주가: 네이버 증권 `m.stock.naver.com/api/stock/{code}/price` 최신 거래일 종가 (이력 종목 제외)
  - 끝나면 `lastRefreshAt` 기록
- `fetchCompanyFinancials({id, crno, bizYear})` → `{found}`: DART 우선, 없으면 금융위원회 기업 재무정보, 네이버 폴백
- `listUsers()`, `createUser({email, password, displayName})`: 사용자 관리 (`invoker: 'public'`, 코드에서 로그인 확인)
- `dailyDartCheck`(매일 08:00 자동 실행)는 **주석 처리**. 사용자 결정: 갱신하기 버튼을 누를 때만 갱신
- 비밀값(Firebase Secret Manager): `DART_API_KEY`, `KRX_API_KEY`(현재 미사용, 호환용), `FSC_FINSTAT_API_KEY`. 코드·저장소에 키를 적지 말 것
- 2026-12 기준 폐기된 외부 API: 공공데이터포털 `GetStockSecuritiesInfoService`(코드 12), `finance.naver.com/item/news_news.naver`(HTTP 410)

## 배포 (`watchlist/`에서)
- 사이트: `firebase deploy --only hosting`
- 규칙: `firebase deploy --only firestore:rules`
- 함수: `cd functions && npm ci` 후 `firebase deploy --only functions:<이름>` (바꾼 함수만 지정)
- 배포와 운영 DB 쓰기는 매번 사용자 승인 후. 배포 후 `curl`로 배포본과 로컬 파일이 같은지 확인
- 클라우드 세션에서는 GitHub Actions(`.github/workflows/deploy-watchlist.yml`)로 **화면만** 배포: 사용자 승인 후 작업 브랜치에 올리는 마지막 커밋 메시지에 `[deploy]`를 넣음. 없으면 배포되지 않음
  - GitHub 저장소 비밀값 `FIREBASE_SERVICE_ACCOUNT_IB_ASSET_PROJECT_1649D` 필요 (`firebase init hosting:github`가 등록. 그 명령이 만드는 워크플로 파일은 커밋하지 않음)
  - 함수와 규칙은 이 방식으로 배포되지 않으므로 PC에서 배포
- 함수 배포가 "Billing disabled"/Healthcheck 실패로 막히면 프로젝트 결제(Blaze) 상태부터 확인
- 새로 만든 callable이 403이면 공개 호출 권한이 안 붙은 것 → `invoker: 'public'` 확인, 안 되면 삭제 후 재생성

## 운영 DB 직접 수정
- 사이트 로그인 계정으로 Firebase JS SDK(`signInWithEmailAndPassword` → `getDoc`/`setDoc` on `watchlist/shared`)를 써서 수정
- 계정 정보는 저장소 밖(로컬 파일 또는 환경 비밀값)에 두고, 비밀번호를 출력·커밋하지 말 것
- **쓰기 전에 반드시 현재 문서를 백업**(저장소 밖 로컬 파일). 문서를 초기화하거나 통째로 덮어쓰지 말고, 읽어서 필요한 필드만 바꿔 다시 쓸 것
- 쓰고 나서 다시 읽어 값 확인

## 작업 시 주의
- 로컬에서 `index.html`을 그냥 열면 **운영 Firestore에 연결**됩니다. 테스트할 때는 `gstatic.com/firebasejs`를 차단하세요
  (Playwright `page.route`로 abort). 그러면 Firebase가 비활성화되어 localStorage와 데모 데이터로 동작합니다.

## 남은 할 일 (2026-12-27 기준)
- 수익증권 펀드 기준가(취득시·최근) 입력 — 사용자가 직접 입력 예정
- 수익증권 일부 종목의 투자단가(`acqPrice`) 미입력 → 사이트 기업 상세에서 확인
- 루트 `index.html`(IPO 대시보드)의 텔레그램 발송 기능은 2026-12-28 삭제(사용 안 함). 토큰은 git 기록에 남아 있으므로 BotFather에서 폐기 필요
- `firebase-functions` 패키지가 구버전(5.x)이라 배포 때 경고. 올리면 코드 수정이 필요할 수 있음
- 작업용 로그인 계정은 작업이 끝나면 콘솔에서 사용 중지
