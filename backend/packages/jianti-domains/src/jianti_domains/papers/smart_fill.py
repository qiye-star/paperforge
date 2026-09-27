"""智能补齐纯逻辑（docs/plan/12 Task 5，R16）：给定当前板块与候选池，把试卷补到目标分值。

无状态：调用方（``jianti_api``）传入当前草稿的板块状态与候选池，这里只算「补哪些题、进哪个板块、
多少分」，不碰数据库。候选池的排序（未被任何试卷用过的在前，其次 ``created_at`` 新的在前，``id``
兜底）由仓储负责（``jianti_adapters.papers.smart_fill_repository``），这里按传入顺序取用。

分配规则：先给当前**没有题的板块**，再按板块顺序轮转，每轮每板块补一道本板块接受题型的题
（跳过还没被用过的候选里第一个符合题型的，同一候选不会进两个板块）；分值 = 该板块
``scoreSequence[板块内序号] ?? defaultScore``（R4），超过剩余差额的跳过（更小的板块继续补）；
``default_score = 0`` 的板块永不补（``score <= 0`` 的判定同时挡住负数与零）；一整轮都补不进就停。
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from decimal import Decimal
from uuid import UUID

from jianti_domains.enums import QuestionType


@dataclass(frozen=True)
class FillSection:
    id: str
    accepted_types: frozenset[QuestionType]
    default_score: Decimal
    score_sequence: tuple[Decimal, ...]
    current_count: int


@dataclass(frozen=True)
class FillCandidate:
    question_id: UUID
    type: QuestionType


@dataclass(frozen=True)
class FillAddition:
    question_id: UUID
    section_id: str
    score: Decimal


@dataclass(frozen=True)
class FillPlan:
    additions: tuple[FillAddition, ...]
    total: Decimal
    shortfall: Decimal


def plan_smart_fill(
    *,
    sections: Sequence[FillSection],
    current_total: Decimal,
    target_total: Decimal,
    candidates: Sequence[FillCandidate],
    max_additions: int,
) -> FillPlan:
    remaining = target_total - current_total
    if remaining <= 0 or max_additions <= 0:
        return FillPlan((), current_total, Decimal(0))
    counts = {s.id: s.current_count for s in sections}
    order = [s for s in sections if s.current_count == 0] + [s for s in sections if s.current_count > 0]
    used: set[UUID] = set()
    additions: list[FillAddition] = []
    progressed = True
    while remaining > 0 and progressed and len(additions) < max_additions:
        progressed = False
        for section in order:
            if remaining <= 0 or len(additions) >= max_additions:
                break
            index = counts[section.id]
            score = (
                section.score_sequence[index]
                if index < len(section.score_sequence)
                else section.default_score
            )
            if score <= 0 or score > remaining:
                continue
            pick = next(
                (c for c in candidates if c.question_id not in used and c.type in section.accepted_types),
                None,
            )
            if pick is None:
                continue
            used.add(pick.question_id)
            counts[section.id] += 1
            remaining -= score
            additions.append(FillAddition(pick.question_id, section.id, score))
            progressed = True
    return FillPlan(tuple(additions), target_total - remaining, remaining)


__all__ = ["FillAddition", "FillCandidate", "FillPlan", "FillSection", "plan_smart_fill"]
