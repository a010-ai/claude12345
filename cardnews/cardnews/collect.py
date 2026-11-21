"""뉴스·시장지표 수집."""
from __future__ import annotations

import csv
import html
import io
import os
import re
from dataclasses import dataclass, field, asdict
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from urllib.parse import quote

import feedparser
import requests
import yaml

KST = timezone(timedelta(hours=9))
UA = {"User-Agent": "Mozilla/5.0 (cardnews-bot)"}


@dataclass
class Article:
    title: str
    url: str
    publisher: str = ""
    published: str = ""
    snippet: str = ""
    query: str = ""
    company: str = ""

    def key(self) -> str:
        return re.sub(r"\W+", "", self.title)[:40]


# ───────────────────────── 뉴스 ─────────────────────────
def _clean(text: str) -> str:
    text = re.sub(r"<[^>]+>", " ", text or "")
    return re.sub(r"\s+", " ", html.unescape(text)).strip()


def google_news(query: str, limit: int, since: datetime) -> list[Article]:
    url = (
        "https://news.google.com/rss/search?q="
        + quote(f"{query} when:2d")
        + "&hl=ko&gl=KR&ceid=KR:ko"
    )
    try:
        resp = requests.get(url, headers=UA, timeout=20)
        resp.raise_for_status()
    except requests.RequestException as e:
        print(f"[news] google 실패 '{query}': {e}")
        return []
    out: list[Article] = []
    for e in feedparser.parse(resp.content).entries:
        try:
            pub = parsedate_to_datetime(e.get("published", ""))
        except (TypeError, ValueError):
            pub = None
        if pub and pub < since:
            continue
        title = _clean(e.get("title", ""))
        publisher = _clean(e.get("source", {}).get("title", "")) if e.get("source") else ""
        if publisher and title.endswith(f" - {publisher}"):
            title = title[: -len(publisher) - 3]
        out.append(Article(
            title=title, url=e.get("link", ""), publisher=publisher,
            published=pub.astimezone(KST).strftime("%m-%d %H:%M") if pub else "",
            snippet=_clean(e.get("summary", ""))[:300], query=query,
        ))
        if len(out) >= limit:
            break
    return out


def naver_news(query: str, limit: int, since: datetime) -> list[Article]:
    """NAVER_CLIENT_ID / NAVER_CLIENT_SECRET 이 있을 때만 사용 (본문 요약 스니펫이 더 풍부)."""
    cid, secret = os.getenv("NAVER_CLIENT_ID"), os.getenv("NAVER_CLIENT_SECRET")
    if not (cid and secret):
        return []
    try:
        resp = requests.get(
            "https://openapi.naver.com/v1/search/news.json",
            params={"query": query, "display": min(limit, 100), "sort": "date"},
            headers={"X-Naver-Client-Id": cid, "X-Naver-Client-Secret": secret},
            timeout=20,
        )
        resp.raise_for_status()
    except requests.RequestException as e:
        print(f"[news] naver 실패 '{query}': {e}")
        return []
    out = []
    for it in resp.json().get("items", []):
        try:
            pub = parsedate_to_datetime(it.get("pubDate", ""))
        except (TypeError, ValueError):
            pub = None
        if pub and pub < since:
            continue
        link = it.get("originallink") or it.get("link", "")
        host = re.sub(r"^https?://(www\.)?([^/]+).*", r"\2", link)
        out.append(Article(
            title=_clean(it.get("title")), url=link, publisher=host,
            published=pub.astimezone(KST).strftime("%m-%d %H:%M") if pub else "",
            snippet=_clean(it.get("description"))[:300], query=query,
        ))
    return out


def search(query: str, limit: int, since: datetime) -> list[Article]:
    return dedupe(naver_news(query, limit, since) + google_news(query, limit, since))


def dedupe(items: list[Article]) -> list[Article]:
    seen, out = set(), []
    for a in items:
        if a.title and a.key() not in seen:
            seen.add(a.key())
            out.append(a)
    return out


# ───────────────────────── 워치리스트 ─────────────────────────
def load_watchlist(path: str) -> list[dict]:
    """워치리스트: 1) WATCHLIST_CSV_URL(구글시트 CSV) 2) watchlist.yaml 순으로 합침."""
    companies: list[dict] = []
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            companies += (yaml.safe_load(f) or {}).get("companies") or []

    csv_url = os.getenv("WATCHLIST_CSV_URL")
    if csv_url:
        try:
            r = requests.get(csv_url, timeout=20)
            r.raise_for_status()
            r.encoding = "utf-8"
            for row in csv.DictReader(io.StringIO(r.text)):
                name = (row.get("기업명") or row.get("name") or "").strip()
                if not name:
                    continue
                split = lambda s: [x.strip() for x in re.split(r"[,/;]", s or "") if x.strip()]
                companies.append({
                    "name": name,
                    "aliases": split(row.get("별칭") or row.get("aliases")),
                    "group": (row.get("구분") or row.get("group") or "").strip(),
                    "note": (row.get("메모") or row.get("note") or "").strip(),
                    "exclude": split(row.get("제외키워드") or row.get("exclude")),
                    "priority": (row.get("우선순위") or row.get("priority") or "").strip(),
                })
            print(f"[watchlist] 구글시트에서 로드 완료")
        except requests.RequestException as e:
            print(f"[watchlist] 구글시트 로드 실패: {e}")

    merged: dict[str, dict] = {}
    for c in companies:
        if c and c.get("name"):
            merged.setdefault(c["name"].strip(), c)
    return list(merged.values())


def company_news(company: dict, limit: int, since: datetime) -> list[Article]:
    names = [company["name"], *(company.get("aliases") or [])]
    excl = [x.lower() for x in (company.get("exclude") or [])]
    items: list[Article] = []
    for n in names:
        items += search(f'"{n}"', limit, since)
    out = []
    for a in dedupe(items):
        text = (a.title + " " + a.snippet).lower()
        if not any(n.lower() in text for n in names):
            continue  # 제목·요약에 기업명이 없는 기사 제외
        if any(x in text for x in excl):
            continue
        a.company = company["name"]
        out.append(a)
    return out[:limit]


# ───────────────────────── 시장지표 ─────────────────────────
def yahoo_quote(symbol: str) -> dict | None:
    url = f"https://query1.finance.yahoo.com/v8/finance/chart/{quote(symbol)}"
    try:
        r = requests.get(url, params={"range": "10d", "interval": "1d"}, headers=UA, timeout=20)
        r.raise_for_status()
        res = r.json()["chart"]["result"][0]
        closes = [c for c in res["indicators"]["quote"][0]["close"] if c is not None]
        price = res["meta"].get("regularMarketPrice") or closes[-1]
        prev = closes[-2] if len(closes) >= 2 else res["meta"].get("chartPreviousClose")
        if closes and abs(closes[-1] - price) > 1e-9:
            prev = closes[-1]  # 장중이면 직전 종가 기준
        return {"value": price, "prev": prev, "spark": closes[-7:]}
    except Exception as e:  # noqa: BLE001
        print(f"[market] {symbol} 실패: {e}")
        return None


def ecos_rate(stat: str, item: str) -> dict | None:
    key = os.getenv("ECOS_API_KEY")
    if not key:
        return None
    end = datetime.now(KST)
    start = end - timedelta(days=14)
    url = (f"https://ecos.bok.or.kr/api/StatisticSearch/{key}/json/kr/1/20/{stat}/D/"
           f"{start:%Y%m%d}/{end:%Y%m%d}/{item}")
    try:
        rows = requests.get(url, timeout=20).json()["StatisticSearch"]["row"]
        vals = [float(r["DATA_VALUE"]) for r in rows]
        return {"value": vals[-1], "prev": vals[-2] if len(vals) > 1 else None, "spark": vals[-7:]}
    except Exception as e:  # noqa: BLE001
        print(f"[market] ECOS {item} 실패: {e}")
        return None


def market_snapshot(settings: dict) -> list[dict]:
    out = []
    for ind in settings.get("indicators", []):
        q = yahoo_quote(ind["symbol"])
        if q:
            out.append(_fmt(ind, q, bp=ind.get("unit") == "%"))
    for r in settings.get("ecos_rates", []):
        q = ecos_rate(r["stat"], r["item"])
        if q:
            out.append(_fmt({**r, "digits": 3, "unit": "%"}, q, bp=True))
    return out


def _fmt(ind: dict, q: dict, bp: bool) -> dict:
    d = ind.get("digits", 2)
    v, p = q["value"], q["prev"]
    chg = (v - p) if p else 0.0
    pct = (chg / p * 100) if p else 0.0
    if bp:
        change = f"{chg * 100:+.1f}bp"
    else:
        change = f"{pct:+.2f}%"
    return {
        "label": ind["label"], "value": f"{v:,.{d}f}{ind.get('unit', '')}",
        "change": change, "dir": "up" if chg > 0 else "down" if chg < 0 else "flat",
        "spark": q.get("spark", []), "raw_pct": round(pct, 2), "raw_bp": round(chg * 100, 1) if bp else None,
    }


def since_time(hours: int) -> datetime:
    return datetime.now(timezone.utc) - timedelta(hours=hours)


def to_dicts(items: list[Article]) -> list[dict]:
    return [asdict(a) for a in items]
