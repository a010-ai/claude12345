"""IB본부 카드뉴스 일일 파이프라인.

  python main.py              # 수집 → 분석 → 렌더 → 발송
  python main.py --no-send    # 발송 없이 이미지만 생성
  python main.py --sample     # API 키 없이 샘플 데이터로 디자인 확인
"""
from __future__ import annotations

import argparse
import json
from datetime import datetime
from pathlib import Path

import yaml

from cardnews import collect
from cardnews.render import build_cards, render

ROOT = Path(__file__).parent
WEEK = "월화수목금토일"


def load_yaml(p: Path) -> dict:
    return yaml.safe_load(p.read_text(encoding="utf-8")) or {}


def gather(cfg: dict, watchlist: list[dict]) -> list[dict]:
    news = cfg.get("news", {})
    since = collect.since_time(news.get("lookback_hours", 30))
    pref = cfg.get("preferred_sources", [])

    market_items: list[collect.Article] = []
    for q in cfg.get("market_queries", []):
        market_items += collect.search(q, news.get("per_query", 12), since)
    market_items = collect.dedupe(market_items)
    # 선호 언론사 우선 정렬, 최대 120건
    market_items.sort(key=lambda a: 0 if any(p in a.publisher for p in pref) else 1)
    market_items = market_items[:120]

    company_items: list[collect.Article] = []
    for c in watchlist:
        found = collect.company_news(c, news.get("per_company", 8), since)
        print(f"[watchlist] {c['name']}: {len(found)}건")
        company_items += found

    articles = collect.to_dicts(collect.dedupe(company_items + market_items))
    print(f"[news] 총 {len(articles)}건 (시황 {len(market_items)}, 기업 {len(company_items)})")
    return articles


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--no-send", action="store_true")
    ap.add_argument("--sample", action="store_true", help="샘플 원고로 렌더링만")
    ap.add_argument("--out", default=str(ROOT / "output"))
    args = ap.parse_args()

    cfg = load_yaml(ROOT / "config" / "settings.yaml")
    watchlist = collect.load_watchlist(str(ROOT / "config" / "watchlist.yaml"))
    now = datetime.now(collect.KST)
    date_label = f"{now:%Y.%m.%d}({WEEK[now.weekday()]})"
    out_dir = Path(args.out) / f"{now:%Y-%m-%d}"
    out_dir.mkdir(parents=True, exist_ok=True)

    if args.sample:
        sample = json.loads((ROOT / "sample_report.json").read_text(encoding="utf-8"))
        market, report = sample["market"], sample["report"]
    else:
        from cardnews.analyze import analyze

        market = collect.market_snapshot(cfg)
        articles = gather(cfg, watchlist)
        (out_dir / "articles.json").write_text(json.dumps(articles, ensure_ascii=False, indent=1), encoding="utf-8")
        report = analyze(cfg, date_label, market, articles, watchlist)
    (out_dir / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")

    cards = build_cards(report, market, watchlist)
    paths = render(cards, market, cfg.get("brand", {}), date_label, out_dir)
    print(f"[render] {len(paths)}장 → {out_dir}")

    if args.no_send or args.sample:
        return
    from cardnews.deliver import send_gmail, send_kakao

    subject = f"[{cfg.get('brand', {}).get('title', '카드뉴스')}] {date_label} {report['headline']}"
    errors = []
    for fn, a in ((send_gmail, (subject, cards, report)), (send_kakao, (cards, report, date_label))):
        try:
            fn(*a)
        except Exception as e:  # noqa: BLE001 — 한 채널 실패가 다른 채널을 막지 않도록
            print(f"[send] {fn.__name__} 실패: {e}")
            errors.append(e)
    if errors:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
