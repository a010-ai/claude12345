"""카카오 '나에게 보내기'용 refresh token 최초 1회 발급 도우미 (내 PC에서 실행).

사용법
  1) python tools/kakao_auth.py <REST_API_KEY> [CLIENT_SECRET]
  2) 출력된 URL을 브라우저로 열어 카카오 로그인·동의
  3) 이동된 주소창의 'code=' 뒤 값을 복사해 붙여넣기
  4) 출력된 refresh_token 을 GitHub Secret KAKAO_REFRESH_TOKEN 에 저장
"""
import sys
from urllib.parse import urlencode

import requests

REDIRECT = "https://localhost"  # 카카오 개발자 콘솔 > 카카오 로그인 > Redirect URI 에 동일하게 등록

if len(sys.argv) < 2:
    sys.exit(__doc__)
rest = sys.argv[1]
secret = sys.argv[2] if len(sys.argv) > 2 else None

print("\n① 아래 URL을 브라우저에서 여세요:\n")
print("https://kauth.kakao.com/oauth/authorize?" + urlencode(
    {"client_id": rest, "redirect_uri": REDIRECT, "response_type": "code", "scope": "talk_message"}))
code = input("\n② 이동된 주소의 code 값을 붙여넣으세요: ").strip()
if "code=" in code:
    code = code.split("code=")[1].split("&")[0]

data = {"grant_type": "authorization_code", "client_id": rest, "redirect_uri": REDIRECT, "code": code}
if secret:
    data["client_secret"] = secret
r = requests.post("https://kauth.kakao.com/oauth/token", data=data, timeout=20)
r.raise_for_status()
tok = r.json()
print("\n③ GitHub Secret 'KAKAO_REFRESH_TOKEN' 에 저장할 값:\n")
print(tok["refresh_token"])
print(f"\n(유효기간 약 {tok.get('refresh_token_expires_in', 0) // 86400}일 — 매일 실행 시 자동 연장)")
