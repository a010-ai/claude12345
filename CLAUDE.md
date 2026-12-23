# 저장소 구성

서로 다른 두 사이트가 들어 있습니다.

| 경로 | 사이트 | 배포 |
|---|---|---|
| `index.html` (루트) | IPO 공모주 일임계약 업무 대시보드 | Vercel (`vercel.json`) |
| `watchlist/` | 관심기업모니터링 (사후관리·조기경보) https://ib-asset-project-1649d.web.app/ | Firebase Hosting |

이 저장소는 공개(public)입니다. 토큰·비밀번호·실제 거래 데이터는 커밋하지 않습니다.

# watchlist (관심기업모니터링)

`watchlist/public/index.html`은 2026-12-23에 배포본을 내려받아 복원한 파일입니다(배포본 최종수정 2026-11-17).
복원 이후의 수정 내역은 git 기록을 참고하세요.
`firebase.json`과 `.firebaserc`는 원본이 아니라 배포본의 동작을 보고 새로 작성한 것입니다.

## 구조
- 빌드 과정 없는 단일 HTML(CSS·JS 포함). Firebase JS SDK 10.13.0 compat 사용.
- 화면(`state.view`): `dashboard`(`renderDashboard`), `ews`(`renderEWS`), `criteria`(`renderCriteria`), `company`(`renderCompany`)
- 보고서: 기업별 `openReport`, 유형별 `openTypeReport` (인쇄/PDF 저장)
- 딜 유형(표시 순서): 수익증권_프로젝트, 공모주일임, Direct_프로젝트(구 주식_프로젝트, 읽을 때 `migrate()`로 변환), 기타_프로젝트(구 기타, 동일하게 변환)
- 등급/기본 스코어: 정상 80, 관찰 64, 주의 52, 경보 36
- 손절선: 전일종가 ≤ 손절선이면 이탈, 10% 이내면 근접 (`stopStatus`)

## 로그인·날짜
- Firebase 이메일/비밀번호 로그인(`setupAuthGate`). 계정은 Firebase 콘솔 > Authentication에서 관리자가 발급.
- 기준일은 `today()`(사용자 PC 날짜), 주가 기준일 기본값은 `prevWeekday()`(주말만 제외, 공휴일 미반영). 날짜를 코드에 고정하지 말 것.

## 데이터
- Firestore 문서 하나 `watchlist/shared`의 `companies` 배열에 전체 기업을 저장하고 `onSnapshot`으로 동기화.
- `save()`는 매번 배열 전체를 덮어씁니다. 필드 구조를 바꿀 때는 기존 데이터와의 호환을 지킬 것.
- 기업 필드: id, name, industry, code, type, crno, bizYear, maturity, team, manager, grade, score, change, listed, market,
  acqPrice, prevClose, priceDate, stopLoss, lastCheck, nextCheck, fin[], finSource, finBS[], finIS[], disc[], news[], triggers[], logs[]
- 추가 필드(선택): archived(전량 매도되어 "이력"으로 표시, 손익·조기경보 집계 제외), holdings[{name,team,manager,qty,lockup,tradableDate}](일임별 보유현황), holdingsDate(보유수량 기준일)
- 담당자는 일임별(holdings[].manager)로만 표시합니다. 기업 단위 manager 필드는 화면에서 쓰지 않으며 기존 값이 남아 있을 수 있습니다. 실명은 이 저장소에 적지 않습니다.
- 관리팀(team): 마크·아너스일임은 IB금융2팀, 나머지 일임은 IB금융1팀. 두 팀에 걸치면 `IB금융1팀, IB금융2팀`.
- 일임 보유수량을 적을 때는 기준일을 함께 기재합니다.

## 서버 (소스 미보유)
Cloud Functions(`asia-northeast3`)의 소스는 이 저장소에 없습니다. 화면에서 호출하는 함수:
- `runDartCheckNow()` → `{added, priceUpdated, newsAdded}`: DART 공시, 네이버 증권 뉴스, 전일종가 갱신
- `fetchCompanyFinancials({id, crno, bizYear})` → `{found}`: DART 우선, 없으면 금융위원회 기업 재무정보

Firestore 보안 규칙 원본도 없습니다.

## 작업 시 주의
- 로컬에서 그대로 열어도 **운영 Firestore에 연결**됩니다. 테스트할 때는 `gstatic.com`을 차단하세요.
  그러면 Firebase가 비활성화되어 localStorage와 데모 데이터로 동작합니다.
- 배포는 `watchlist/`에서 호스팅만: `firebase deploy --only hosting`
  (함수·규칙 원본이 없으므로 `--only hosting`을 빼지 말 것)
