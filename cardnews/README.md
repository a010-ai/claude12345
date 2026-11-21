# IB본부 데일리 카드뉴스 자동화

평일마다 오전 7시쯤 아래 카드뉴스를 만들어 **Gmail**과 **카카오톡 '나에게 보내기'**로 보냅니다.

| 카드 | 내용 |
|---|---|
| 1장: 시황 요약 | 지표 8종 + 스파크라인(KOSPI·KOSDAQ·환율·S&P·나스닥·美10년물·국고3년·회사채AA-), 3줄 요약, IB본부 체크포인트, 목차 |
| 2~6장: 주제별 근거 | 요약 카드에 나온 주제별로 1장씩: 핵심 사실, **IB본부 시사점**, 리스크 등급, 출처 |
| 7장~: 워치리스트 | 등록 기업 관련 실질 뉴스가 있을 때만 기업당 1장 |

```
GitHub Actions(크론) → 뉴스 수집(Google News RSS·네이버) + 지표(Yahoo·한국은행 ECOS)
   → Claude 분석(JSON 원고) → HTML 템플릿 → PNG(1080×1350) → Gmail / 카카오톡
```

- 출처 URL은 모델이 만들지 않습니다. 기사 번호로만 인용하게 하고, 코드가 번호를 실제 기사로 바꿉니다.
- 국내 관례대로 상승은 빨강, 하락은 파랑입니다.
- 만든 이미지는 Actions 아티팩트에 30일 보관됩니다.

---

## 1. 기업 리스트(워치리스트) 넣는 방법

### 방법 A: `config/watchlist.yaml` 수정 (기본)
GitHub 웹이나 모바일 앱에서 `cardnews/config/watchlist.yaml`을 열고 ✏️를 눌러 수정한 뒤 Commit하면 됩니다. 다음 발송부터 반영됩니다.

```yaml
companies:
  - name: 익스톨            # 필수. 검색어로 그대로 쓰입니다
    aliases: [XTOL]         # 선택. 영문명·약칭·옛 사명
    group: 보유자산          # 보유자산 / 인수금융 / 구조화금융 / PF / 투자검토 / 관심
    note: 메자닌 보유        # 카드에 표시할 짧은 메모
    exclude: [동명이인키워드] # 이 단어가 들어간 기사는 제외
```

### 방법 B: 구글 시트 (엑셀처럼 편집, 여러 명이 관리할 때)
1. 구글 시트 첫 행에 `기업명 | 별칭 | 구분 | 메모 | 제외키워드`를 적습니다. 별칭·제외키워드는 쉼표로 구분합니다.
2. **파일 → 공유 → 웹에 게시 → 해당 시트 → CSV**로 게시하고 링크를 복사합니다.
3. 그 링크를 GitHub Secret `WATCHLIST_CSV_URL`에 저장합니다.
4. YAML과 시트를 함께 쓰면 두 목록이 합쳐집니다.

> ⚠️ 기업명과 메모는 분석을 위해 Claude API로 전송됩니다. 약정금액, 금리, 담보 조건 같은 대외비는 적지 마세요. 구글 시트 '웹에 게시' 링크는 링크를 아는 사람 누구나 볼 수 있습니다.

### 방법 C: Claude에게 목록 붙여넣기
채팅에 엑셀 표를 그대로 붙여넣고 "워치리스트에 반영해줘"라고 하면 YAML로 바꿔 커밋해 드립니다.

---

## 2. 최초 설정 (1회, 약 30분)

GitHub 저장소 → **Settings → Secrets and variables → Actions → New repository secret**

| Secret | 필수 | 발급 방법 |
|---|---|---|
| `ANTHROPIC_API_KEY` | ✅ | console.anthropic.com → API Keys |
| `GMAIL_USER` | ✅ | 보내는 Gmail 주소 |
| `GMAIL_APP_PASSWORD` | ✅ | Google 계정 → 보안 → 2단계 인증 켜기 → **앱 비밀번호** 16자리 |
| `GMAIL_TO` | | 받는 사람(쉼표 구분). 비우면 본인에게 보냄 |
| `KAKAO_REST_API_KEY` | ✅ | 아래 3번 참고 |
| `KAKAO_REFRESH_TOKEN` | ✅ | 아래 3번 참고 |
| `KAKAO_CLIENT_SECRET` | | 카카오 앱에서 Client Secret을 켠 경우에만 |
| `KAKAO_LINK_URL` | | 카톡 메시지를 눌렀을 때 열 기본 URL. 앱에 등록한 도메인이어야 함 |
| `GH_SECRETS_PAT` | 권장 | 카카오 토큰 자동 갱신용. GitHub → Settings → Developer settings → Fine-grained token → 이 저장소, **Secrets: Read and write** |
| `NAVER_CLIENT_ID` / `NAVER_CLIENT_SECRET` | 권장 | developers.naver.com → 애플리케이션 등록 → 검색 API. 기사 요약 품질이 좋아짐 |
| `ECOS_API_KEY` | 권장 | ecos.bok.or.kr → 인증키 신청. 국고채·회사채·CD 금리 표시 |
| `WATCHLIST_CSV_URL` | | 위 방법 B |

## 3. 카카오톡 '나에게 보내기' 설정
1. [developers.kakao.com](https://developers.kakao.com) → 내 애플리케이션 → 앱 생성
2. **앱 키 → REST API 키**를 `KAKAO_REST_API_KEY`에 저장합니다.
3. **카카오 로그인 → 활성화 ON**으로 바꾸고, Redirect URI에 `https://localhost`를 등록합니다.
4. **카카오 로그인 → 동의항목 → 카카오톡 메시지 전송(talk_message)**을 '선택 동의'로 켭니다.
5. **플랫폼 → Web**에 `KAKAO_LINK_URL`로 쓸 도메인을 등록합니다. 기사 원문으로 이동하려면 주요 언론사 도메인도 함께 등록하세요. 등록하지 않은 도메인 링크는 눌러도 열리지 않습니다.
6. 내 PC에서 아래 명령을 실행하고 안내에 따라 로그인하면 `refresh_token`이 출력됩니다. 이 값을 `KAKAO_REFRESH_TOKEN`에 저장합니다.
   ```bash
   pip install requests
   python cardnews/tools/kakao_auth.py <REST_API_KEY>
   ```
7. refresh token은 약 2개월 동안 유효합니다. 만료 1개월 전부터 매일 실행할 때 새 토큰이 발급되는데, `GH_SECRETS_PAT`이 있으면 Secret도 자동으로 바뀝니다. 없으면 로그에 경고가 뜨므로 6번을 다시 하면 됩니다.

## 4. 실행
- **자동**: 평일(월~금) 06:47 KST에 시작해 보통 5분 안에 도착합니다. GitHub 크론은 최대 수십 분까지 늦어질 수 있습니다.
- **수동**: Actions 탭 → "IB 카드뉴스 일일 발송" → Run workflow. `send`를 끄면 발송 없이 이미지만 만듭니다.
- ⚠️ 예약 실행은 이 워크플로가 **기본 브랜치(main)에 있어야** 동작합니다.

## 5. 맞춤 설정 (`config/settings.yaml`)
- `market_queries`: 시황 뉴스 검색어. 본부 관심사(PF, 인수금융, ABSTB 등)에 맞게 더하거나 뺍니다.
- `indicators` / `ecos_rates`: 요약 카드 지표. 8칸이 한 화면에 들어갑니다.
- `llm.max_topics`, `llm.max_company_cards`: 카드 수
- `preferred_sources`: 우선 반영할 언론사
- 디자인: `cardnews/templates/card.html.j2`

로컬 미리보기(API 키 없이 디자인만 확인):
```bash
pip install -r requirements.txt && python -m playwright install chromium
python main.py --sample          # output/날짜/ 에 PNG 생성
```

## 6. 비용 및 한계
- Claude API는 하루 1회 호출(입력 기사 약 150건)로 1회 약 300~700원(월 1~1.5만원) 수준입니다. Gmail, 카카오, 네이버, ECOS는 무료 한도 안에서 쓸 수 있습니다.
- 더벨·딜사이트 같은 유료 기사는 **제목과 검색 요약만** 활용합니다. 본문은 로그인 없이 수집하지 않습니다.
- AI 요약이므로 투자 판단 전에는 카드의 출처 원문을 반드시 확인하세요.
