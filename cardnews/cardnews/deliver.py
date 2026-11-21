"""발송: Gmail(SMTP, 앱 비밀번호)."""
from __future__ import annotations

import html
import os
import smtplib
from email.mime.image import MIMEImage
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from pathlib import Path


# ───────────────────────── Gmail ─────────────────────────
def send_gmail(subject: str, cards: list[dict], report: dict) -> None:
    user, pw = os.getenv("GMAIL_USER"), os.getenv("GMAIL_APP_PASSWORD")
    to = [x.strip() for x in (os.getenv("GMAIL_TO") or user or "").split(",") if x.strip()]
    if not (user and pw and to):
        raise SystemExit("[gmail] GMAIL_USER / GMAIL_APP_PASSWORD 시크릿이 없습니다.")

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
