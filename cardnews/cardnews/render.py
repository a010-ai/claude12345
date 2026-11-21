"""카드 HTML → PNG (1080x1350)."""
from __future__ import annotations

import os
from pathlib import Path

from jinja2 import Environment, FileSystemLoader, select_autoescape

TEMPLATES = Path(__file__).parent / "templates"


def sparkline(values: list[float], direction: str) -> str:
    vals = [v for v in values if v is not None]
    if len(vals) < 2:
        return ""
    w, h = 70, 26
    lo, hi = min(vals), max(vals)
    span = (hi - lo) or 1
    pts = " ".join(f"{i * w / (len(vals) - 1):.1f},{h - (v - lo) / span * h:.1f}" for i, v in enumerate(vals))
    color = {"up": "#D6372B", "down": "#1F5FD1"}.get(direction, "#6B7280")
    return (f'<svg width="{w}" height="{h + 2}" viewBox="0 -1 {w} {h + 2}">'
            f'<polyline fill="none" stroke="{color}" stroke-width="2.5" points="{pts}"/></svg>')


def build_cards(report: dict, market: list[dict], watchlist: list[dict]) -> list[dict]:
    for m in market:
        m["svg"] = sparkline(m.get("spark", []), m["dir"])
    wl = {c["name"]: c for c in watchlist}
    cards = [{"kind": "summary", "d": report, "slug": "00_summary"}]
    for i, t in enumerate(report.get("topics", []), 1):
        cards.append({"kind": "topic", "d": t, "slug": f"{i:02d}_topic"})
    n = len(cards)
    for j, c in enumerate(report.get("companies", [])):
        meta = wl.get(c["name"], {})
        c.setdefault("group", meta.get("group", ""))
        c.setdefault("note", meta.get("note", ""))
        cards.append({"kind": "company", "d": c, "slug": f"{n + j:02d}_company"})
    return cards


def render(cards: list[dict], market: list[dict], brand: dict, date_label: str, out_dir: Path) -> list[Path]:
    from playwright.sync_api import sync_playwright

    env = Environment(loader=FileSystemLoader(TEMPLATES), autoescape=select_autoescape(["html", "j2"]))
    tpl = env.get_template("card.html.j2")
    out_dir.mkdir(parents=True, exist_ok=True)
    paths: list[Path] = []
    launch = {}
    if os.getenv("CHROMIUM_PATH"):
        launch["executable_path"] = os.environ["CHROMIUM_PATH"]
    with sync_playwright() as p:
        browser = p.chromium.launch(**launch)
        page = browser.new_page(viewport={"width": 1080, "height": 1350}, device_scale_factor=1)
        for idx, card in enumerate(cards, 1):
            html = tpl.render(kind=card["kind"], d=card["d"], market=market, brand=brand,
                              date_label=date_label, page=idx, total=len(cards))
            html_path = out_dir / f"{card['slug']}.html"
            html_path.write_text(html, encoding="utf-8")
            page.goto(html_path.resolve().as_uri(), wait_until="networkidle")
            page.evaluate("document.fonts.ready")
            png = out_dir / f"{card['slug']}.png"
            page.screenshot(path=str(png), full_page=False)
            card["png"] = png
            paths.append(png)
        browser.close()
    return paths
