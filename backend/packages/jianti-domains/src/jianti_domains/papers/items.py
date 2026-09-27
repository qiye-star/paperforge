"""组卷条目的纯逻辑校验（docs/plan/12 §4.3 Step 6）：分值合法性、条目整体规则

（数量、去重、板块归属、共用材料连续性）。落库前的最后一道闸，``jianti_api``/
``jianti_adapters`` 都不重复实现这些判定。
"""

from __future__ import annotations

from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass
from decimal import Decimal
from typing import Final
from uuid import UUID

from jianti_core.errors import ValidationError

#: 每卷最多题数（docs/plan/12 全局约束「条目」）。
MAX_ITEMS: Final = 500


@dataclass(frozen=True)
class ItemSpec:
    question_id: UUID
    section_id: str
    score: Decimal


def check_score(score: Decimal) -> None:
    """``0 ≤ score ≤ 100``，步长 0.5，否则 ``ValidationError(extra={"reason": "invalid_score"})``。"""
    if not (Decimal("0") <= score <= Decimal("100")):
        raise ValidationError(reason="invalid_score")
    doubled = score * 2
    if doubled != doubled.to_integral_value():
        raise ValidationError(reason="invalid_score")


def check_items(
    items: Sequence[ItemSpec],
    *,
    section_ids: Collection[str],
    material_of: Mapping[UUID, UUID | None],
) -> None:
    """1..500、``question_id`` 不重复、板块存在、分值合法、同一材料的条目连续且同板块；

    违反时 ``ValidationError(extra={"reason": ...})``，``reason`` 见各分支。

    材料连续性判定（R7 服务端校验）：按 ``items`` 顺序扫，记录每个 ``material_id`` 第一次
    出现时所在的板块；它再次出现时，如果与**上一个条目**的 ``material_id`` 不同（说明中间
    被别的题或别的材料隔开了）或板块与首次出现时不同，都判定为不连续。
    """
    if not items:
        raise ValidationError(reason="empty")
    if len(items) > MAX_ITEMS:
        raise ValidationError(reason="too_many")

    seen_questions: set[UUID] = set()
    for item in items:
        if item.question_id in seen_questions:
            raise ValidationError(reason="duplicate_question")
        seen_questions.add(item.question_id)
        if item.section_id not in section_ids:
            raise ValidationError(reason="unknown_section")
        check_score(item.score)

    first_index: dict[UUID, int] = {}
    first_section: dict[UUID, str] = {}
    for idx, item in enumerate(items):
        material_id = material_of.get(item.question_id)
        if material_id is None:
            continue
        if material_id not in first_index:
            first_index[material_id] = idx
            first_section[material_id] = item.section_id
            continue
        previous_material_id = material_of.get(items[idx - 1].question_id)
        if previous_material_id != material_id or item.section_id != first_section[material_id]:
            raise ValidationError(reason="material_not_contiguous")


def total_score(items: Iterable[ItemSpec]) -> Decimal:
    total = Decimal("0")
    for item in items:
        total += item.score
    return total
