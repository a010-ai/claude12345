"""Claude로 기사 묶음을 IB본부 관점 카드뉴스 원고(JSON)로 변환."""
from __future__ import annotations

import json

import anthropic

SYSTEM = """당신은 자산규모 7천억원 이상 저축은행 IB금융본부의 리서치 담당자입니다.
매일 아침 본부원(인수금융·구조화금융·부동산PF·메자닌/지분투자 담당)이 3분 안에 읽을 카드뉴스 원고를 씁니다.

원칙
- 제공된 기사 목록과 시장지표에 있는 사실만 사용합니다. 기사에 없는 수치·사실을 만들지 않습니다.
- 출처는 반드시 기사 번호(idx)로 표기합니다.
- 일반 독자용 해설이 아니라 '우리 본부 자산·딜에 무슨 의미인가'를 씁니다:
  조달금리·대출금리 스프레드, 차주 신용·담보가치, 리파이낸싱/엑시트 환경, PF 사업장 리스크,
  메자닌 전환·상환 가능성, 업권 규제(충당금·LTV·건전성) 등.
- 문장은 짧고 명사형 종결("~확대", "~우려")을 선호합니다. 카드 한 장에 들어가야 하므로 분량 제한을 지킵니다.
- 같은 사건을 다룬 기사는 하나의 주제로 묶습니다.
- 워치리스트 기업: 기사가 해당 기업에 관한 실질적 내용(투자유치, 실적, 신용, 소송, M&A, 상장, 경영진 변동 등)일 때만 카드를 만듭니다.
  동명이인·단순 언급·광고성 기사는 제외합니다. 해당 기사가 없으면 companies는 빈 배열입니다."""

SOURCE = {
    "type": "array", "items": {"type": "integer"},
    "description": "근거 기사 idx 목록",
}

SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["headline", "mood", "three_lines", "ib_view", "topics", "companies"],
    "properties": {
        "headline": {"type": "string", "description": "오늘 시황 한 줄 헤드라인, 22자 이내"},
        "mood": {"type": "string", "enum": ["위험선호", "중립", "위험회피"]},
        "three_lines": {"type": "array", "items": {"type": "string"},
                         "description": "3줄 요약, 각 32자 이내"},
        "ib_view": {"type": "string", "description": "IB본부 오늘의 체크포인트, 70자 이내"},
        "topics": {
            "type": "array",
            "items": {
                "type": "object", "additionalProperties": False,
                "required": ["category", "title", "subtitle", "bullets", "ib_implication", "risk", "sources"],
                "properties": {
                    "category": {"type": "string", "enum": [
                        "금리·채권", "증시", "환율·원자재", "부동산·PF", "인수금융·PE",
                        "구조화·유동화", "크레딧·신용", "벤처·IPO", "규제·업권", "글로벌"]},
                    "title": {"type": "string", "description": "28자 이내"},
                    "subtitle": {"type": "string", "description": "40자 이내"},
                    "bullets": {"type": "array", "items": {"type": "string"},
                                "description": "핵심 사실 3~4개, 각 45자 이내"},
                    "ib_implication": {"type": "string", "description": "우리 본부 시사점, 80자 이내"},
                    "risk": {"type": "string", "enum": ["기회", "중립", "주의", "경고"]},
                    "sources": SOURCE,
                },
            },
        },
        "companies": {
            "type": "array",
            "items": {
                "type": "object", "additionalProperties": False,
                "required": ["name", "title", "bullets", "ib_implication", "signal", "sources"],
                "properties": {
                    "name": {"type": "string", "description": "워치리스트의 기업명 그대로"},
                    "title": {"type": "string", "description": "28자 이내"},
                    "bullets": {"type": "array", "items": {"type": "string"},
                                "description": "3~4개, 각 45자 이내"},
                    "ib_implication": {"type": "string", "description": "보유·검토 관점 시사점, 80자 이내"},
                    "signal": {"type": "string", "enum": ["긍정", "중립", "주의", "경고"]},
                    "sources": SOURCE,
                },
            },
        },
    },
}


def build_prompt(date_label: str, market: list[dict], articles: list[dict],
                 watchlist: list[dict], max_topics: int, max_companies: int) -> str:
    mk = "\n".join(f"- {m['label']}: {m['value']} ({m['change']})" for m in market) or "- (지표 없음)"
    wl = "\n".join(
        f"- {c['name']} [{c.get('group', '')}] {c.get('note', '')}".rstrip() for c in watchlist
    ) or "- (없음)"
    lines = []
    for i, a in enumerate(articles):
        tag = f"[기업:{a['company']}]" if a.get("company") else f"[검색:{a.get('query', '')}]"
        lines.append(f"{i}. {tag} {a['title']} | {a.get('publisher', '')} {a.get('published', '')}\n"
                     f"   {a.get('snippet', '')}")
    return f"""기준일: {date_label}

## 시장지표
{mk}

## 워치리스트 기업
{wl}

## 수집 기사 (idx. [태그] 제목 | 언론사 시각 / 요약)
{chr(10).join(lines)}

## 작성 요청
- topics: IB본부에 중요한 순서로 최대 {max_topics}개. 시황 전반(금리·증시·환율)과 업권 이슈(PF·인수금융·구조화·크레딧·규제)를 균형 있게.
- companies: 워치리스트 기업 관련 실질 뉴스가 있는 경우만, 최대 {max_companies}개.
- headline/three_lines/ib_view는 topics 전체를 아우르는 요약 카드용입니다."""


def analyze(cfg: dict, date_label: str, market: list[dict], articles: list[dict],
            watchlist: list[dict]) -> dict:
    llm = cfg.get("llm", {})
    client = anthropic.Anthropic()
    prompt = build_prompt(date_label, market, articles, watchlist,
                          llm.get("max_topics", 5), llm.get("max_company_cards", 6))
    response = client.beta.messages.create(
        model=llm.get("model", "claude-opus-5-5"),
        max_tokens=16000,
        betas=["server-side-fallback-2026-07-01"],
        fallbacks="default",
        thinking={"type": "adaptive"},
        output_config={"effort": llm.get("effort", "high"),
                       "format": {"type": "json_schema", "schema": SCHEMA}},
        system=SYSTEM,
        messages=[{"role": "user", "content": prompt}],
    )
    if response.stop_reason == "refusal":
        raise RuntimeError(f"Claude가 요청을 거절했습니다: {response.stop_details}")
    if response.stop_reason == "max_tokens":
        raise RuntimeError("응답이 max_tokens에서 잘렸습니다.")
    text = next(b.text for b in response.content if b.type == "text")
    data = json.loads(text)
    return attach_sources(data, articles)


def attach_sources(data: dict, articles: list[dict]) -> dict:
    """idx → 실제 기사(제목·언론사·URL)로 치환. 모델이 URL을 만들어내지 않도록."""
    def resolve(ids):
        out = []
        for i in ids or []:
            if isinstance(i, int) and 0 <= i < len(articles):
                a = articles[i]
                out.append({"title": a["title"], "publisher": a.get("publisher", ""), "url": a["url"]})
        return out[:3]
    for t in data.get("topics", []):
        t["sources"] = resolve(t.get("sources"))
    for c in data.get("companies", []):
        c["sources"] = resolve(c.get("sources"))
    return data
