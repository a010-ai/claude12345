"""발송: Gmail(SMTP, 앱 비밀번호) + 카카오톡 '나에게 보내기'."""
from __future__ import annotations

import base64
import html
import json
import os
import smtplib
from email.mime.image import MIMEImage
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from pathlib import Path

import requests


# ───────────────────────── Gmail ─────────────────────────
def send_gmail(subject: str, cards: list[dict], report: dict) -> None:
    user, pw = os.getenv("GMAIL_USER"), os.getenv("GMAIL_APP_PASSWORD")
    to = [x.strip() for x in (os.getenv("GMAIL_TO") or user or "").split(",") if x.strip()]
    if not (user and pw and to):
        print("[gmail] GMAIL_USER / GMAIL_APP_PASSWORD 미설정 → 건너뜀")
        return

    msg = MIMEMultipart("related")
    msg["Subject"], msg["From"], msg["To"] = subject, user, ", ".join(to)
    alt = MIMEMultipart("alternative")
    msg.attach(alt)

    blocks = []
    for i, c in enumerate(cards):
        links = "".join(
            f'<div style="font-size:13px;margin:2px 0"><a href="{html.escape(s["url"])}">'
            f'{html.escape(s["publisher"])} · {html.escape(s["title"])}</a></div>'
            for s in c["d"].get("sources", []) if c["kind"] != "summary"
        )
        blocks.append(f'<div style="margin:0 0 28px"><img src="cid:card{i}" width="540" '
                      f'style="width:100%;max-width:540px;border-radius:12px;display:block">{links}</div>')
    body = (f'<div style="font-family:sans-serif;max-width:560px;margin:auto">'
            f'<h2 style="font-size:18px">{html.escape(report["headline"])}</h2>{"".join(blocks)}'
            f'<p style="font-size:12px;color:#888">AI 요약 자료입니다. 투자판단 전 원문을 확인하세요.</p></div>')
    plain = "\n".join([report["headline"], *report.get("three_lines", []), "", report.get("ib_view", "")])
    alt.attach(MIMEText(plain, "plain", "utf-8"))
    alt.attach(MIMEText(body, "html", "utf-8"))

    for i, c in enumerate(cards):
        img = MIMEImage(Path(c["png"]).read_bytes(), "png")
        img.add_header("Content-ID", f"<card{i}>")
        img.add_header("Content-Disposition", "inline", filename=Path(c["png"]).name)
        msg.attach(img)

    with smtplib.SMTP("smtp.gmail.com", 587, timeout=60) as s:
        s.starttls()
        s.login(user, pw)
        s.sendmail(user, to, msg.as_string())
    print(f"[gmail] 발송 완료 → {len(to)}명")


# ───────────────────────── Kakao ─────────────────────────
KAUTH = "https://kauth.kakao.com/oauth/token"
KAPI = "https://kapi.kakao.com"


def kakao_access_token() -> str | None:
    rest, refresh = os.getenv("KAKAO_REST_API_KEY"), os.getenv("KAKAO_REFRESH_TOKEN")
    if not (rest and refresh):
        return None
    data = {"grant_type": "refresh_token", "client_id": rest, "refresh_token": refresh}
    if os.getenv("KAKAO_CLIENT_SECRET"):
        data["client_secret"] = os.environ["KAKAO_CLIENT_SECRET"]
    r = requests.post(KAUTH, data=data, timeout=20)
    r.raise_for_status()
    tok = r.json()
    if tok.get("refresh_token"):  # 만료 1개월 전부터 새 refresh token이 발급됨 → 시크릿 갱신
        print("[kakao] 새 refresh token 발급됨 → GitHub Secret 갱신 시도")
        update_github_secret("KAKAO_REFRESH_TOKEN", tok["refresh_token"])
    return tok["access_token"]


def update_github_secret(name: str, value: str) -> None:
    """GH_SECRETS_PAT(repo secrets 쓰기 권한) 이 있으면 저장소 시크릿을 자동 갱신."""
    pat, repo = os.getenv("GH_SECRETS_PAT"), os.getenv("GITHUB_REPOSITORY")
    if not (pat and repo):
        print(f"[kakao] ⚠️ GH_SECRETS_PAT 없음 — {name}을 수동으로 갱신해야 합니다 (약 1개월 내).")
        return
    from nacl import encoding, public

    h = {"Authorization": f"Bearer {pat}", "Accept": "application/vnd.github+json"}
    key = requests.get(f"https://api.github.com/repos/{repo}/actions/secrets/public-key", headers=h, timeout=20).json()
    box = public.SealedBox(public.PublicKey(key["key"].encode(), encoding.Base64Encoder()))
    enc = base64.b64encode(box.encrypt(value.encode())).decode()
    r = requests.put(f"https://api.github.com/repos/{repo}/actions/secrets/{name}", headers=h,
                     json={"encrypted_value": enc, "key_id": key["key_id"]}, timeout=20)
    print(f"[kakao] 시크릿 갱신 {'성공' if r.ok else '실패: ' + r.text}")


def kakao_upload_image(token: str, path: Path) -> str | None:
    """카카오 메시지용 이미지 업로드 → 카카오 서버 이미지 URL."""
    try:
        with open(path, "rb") as f:
            r = requests.post(f"{KAPI}/v2/api/talk/message/image/upload",
                              headers={"Authorization": f"Bearer {token}"},
                              files={"file": (path.name, f, "image/png")}, timeout=30)
        r.raise_for_status()
        return r.json()["infos"]["original"]["url"]
    except Exception as e:  # noqa: BLE001
        print(f"[kakao] 이미지 업로드 실패({path.name}): {e}")
        return None


def _memo(token: str, template: dict) -> bool:
    r = requests.post(f"{KAPI}/v2/api/talk/memo/default/send",
                      headers={"Authorization": f"Bearer {token}"},
                      data={"template_object": json.dumps(template, ensure_ascii=False)}, timeout=20)
    if not r.ok:
        print(f"[kakao] 전송 실패: {r.status_code} {r.text}")
    return r.ok


def send_kakao(cards: list[dict], report: dict, date_label: str) -> None:
    token = kakao_access_token()
    if not token:
        print("[kakao] KAKAO_REST_API_KEY / KAKAO_REFRESH_TOKEN 미설정 → 건너뜀")
        return
    home = os.getenv("KAKAO_LINK_URL", "https://news.google.com/?hl=ko&gl=KR&ceid=KR:ko")
    base = os.getenv("IMAGE_BASE_URL", "").rstrip("/")
    sent = 0
    for c in cards:
        url = f"{base}/{Path(c['png']).name}" if base else kakao_upload_image(token, Path(c["png"]))
        d = c["d"]
        if c["kind"] == "summary":
            title, desc = f"[{date_label}] {d['headline']}", " / ".join(d.get("three_lines", []))
        elif c["kind"] == "topic":
            title, desc = f"[{d['category']}] {d['title']}", d.get("ib_implication", "")
        else:
            title, desc = f"[워치] {d['name']} · {d['title']}", d.get("ib_implication", "")
        src = (d.get("sources") or [{}])[0].get("url") or home
        if url:
            tpl = {"object_type": "feed",
                   "content": {"title": title[:100], "description": desc[:200], "image_url": url,
                               "image_width": 1080, "image_height": 1350,
                               "link": {"web_url": src, "mobile_web_url": src}},
                   "buttons": [{"title": "원문 보기", "link": {"web_url": src, "mobile_web_url": src}}]}
        else:  # 이미지 실패 시 텍스트로라도
            tpl = {"object_type": "text", "text": f"{title}\n\n{desc}"[:200],
                   "link": {"web_url": src, "mobile_web_url": src}, "button_title": "원문 보기"}
        sent += _memo(token, tpl)
    print(f"[kakao] {sent}/{len(cards)}건 전송")
