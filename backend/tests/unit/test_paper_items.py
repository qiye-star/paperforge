"""``jianti_domains.papers.items``：组卷条目校验（docs/plan/12 §4.3 Step 6/7）。"""

from __future__ import annotations

from decimal import Decimal
from uuid import UUID, uuid4

import pytest

from jianti_core.errors import ValidationError
from jianti_domains.papers.items import ItemSpec, check_items, check_score, total_score

SECTIONS = {"objective", "subjective"}


def _spec(section: str = "objective", score: Decimal = Decimal("5")) -> ItemSpec:
    return ItemSpec(question_id=uuid4(), section_id=section, score=score)


# ── check_score ──────────────────────────────────────────────────────


def test_check_score_accepts_boundaries_and_half_steps() -> None:
    check_score(Decimal("0"))
    check_score(Decimal("100"))
    check_score(Decimal("0.5"))
    check_score(Decimal("62.5"))


def test_check_score_rejects_above_100() -> None:
    with pytest.raises(ValidationError) as exc_info:
        check_score(Decimal("100.5"))
    assert exc_info.value.extra == {"reason": "invalid_score"}


def test_check_score_rejects_below_0() -> None:
    with pytest.raises(ValidationError) as exc_info:
        check_score(Decimal("-0.5"))
    assert exc_info.value.extra == {"reason": "invalid_score"}


def test_check_score_rejects_non_half_step() -> None:
    with pytest.raises(ValidationError) as exc_info:
        check_score(Decimal("1.3"))
    assert exc_info.value.extra == {"reason": "invalid_score"}


# ── check_items：每个 reason 一条 ─────────────────────────────────────


def test_check_items_rejects_empty() -> None:
    with pytest.raises(ValidationError) as exc_info:
        check_items([], section_ids=SECTIONS, material_of={})
    assert exc_info.value.extra == {"reason": "empty"}


def test_check_items_rejects_more_than_500() -> None:
    items = [_spec() for _ in range(501)]
    with pytest.raises(ValidationError) as exc_info:
        check_items(items, section_ids=SECTIONS, material_of={})
    assert exc_info.value.extra == {"reason": "too_many"}


def test_check_items_accepts_exactly_500() -> None:
    items = [_spec() for _ in range(500)]
    check_items(items, section_ids=SECTIONS, material_of={})


def test_check_items_rejects_duplicate_question() -> None:
    question_id = uuid4()
    items = [
        ItemSpec(question_id, "objective", Decimal("5")),
        ItemSpec(question_id, "objective", Decimal("5")),
    ]
    with pytest.raises(ValidationError) as exc_info:
        check_items(items, section_ids=SECTIONS, material_of={})
    assert exc_info.value.extra == {"reason": "duplicate_question"}


def test_check_items_rejects_unknown_section() -> None:
    items = [_spec(section="ghost-section")]
    with pytest.raises(ValidationError) as exc_info:
        check_items(items, section_ids=SECTIONS, material_of={})
    assert exc_info.value.extra == {"reason": "unknown_section"}


def test_check_items_rejects_invalid_score() -> None:
    items = [_spec(score=Decimal("1.3"))]
    with pytest.raises(ValidationError) as exc_info:
        check_items(items, section_ids=SECTIONS, material_of={})
    assert exc_info.value.extra == {"reason": "invalid_score"}


# ── 共用材料连续性（R7）──────────────────────────────────────────────


def test_check_items_material_a_a_b_a_is_rejected() -> None:
    """A-A-B-A：第二个 A 组被 B 隔断，不连续。"""
    a1, a2, b1, a3 = uuid4(), uuid4(), uuid4(), uuid4()
    material_a, material_b = uuid4(), uuid4()
    items = [
        ItemSpec(a1, "objective", Decimal("5")),
        ItemSpec(a2, "objective", Decimal("5")),
        ItemSpec(b1, "objective", Decimal("5")),
        ItemSpec(a3, "objective", Decimal("5")),
    ]
    material_of: dict[UUID, UUID | None] = {a1: material_a, a2: material_a, b1: material_b, a3: material_a}
    with pytest.raises(ValidationError) as exc_info:
        check_items(items, section_ids=SECTIONS, material_of=material_of)
    assert exc_info.value.extra == {"reason": "material_not_contiguous"}


def test_check_items_material_a_a_across_sections_is_rejected() -> None:
    """A-A 紧邻但跨了板块：仍然不连续（同一材料必须同属一个板块）。"""
    a1, a2 = uuid4(), uuid4()
    material_a = uuid4()
    items = [
        ItemSpec(a1, "objective", Decimal("5")),
        ItemSpec(a2, "subjective", Decimal("10")),
    ]
    material_of: dict[UUID, UUID | None] = {a1: material_a, a2: material_a}
    with pytest.raises(ValidationError) as exc_info:
        check_items(items, section_ids=SECTIONS, material_of=material_of)
    assert exc_info.value.extra == {"reason": "material_not_contiguous"}


def test_check_items_material_a_a_b_b_passes() -> None:
    """A-A-B-B：两组材料各自连续、各自同板块，允许。"""
    a1, a2, b1, b2 = uuid4(), uuid4(), uuid4(), uuid4()
    material_a, material_b = uuid4(), uuid4()
    items = [
        ItemSpec(a1, "objective", Decimal("5")),
        ItemSpec(a2, "objective", Decimal("5")),
        ItemSpec(b1, "objective", Decimal("5")),
        ItemSpec(b2, "objective", Decimal("5")),
    ]
    material_of: dict[UUID, UUID | None] = {a1: material_a, a2: material_a, b1: material_b, b2: material_b}
    check_items(items, section_ids=SECTIONS, material_of=material_of)


def test_check_items_items_without_material_are_unaffected() -> None:
    items = [_spec(), _spec(), _spec()]
    check_items(items, section_ids=SECTIONS, material_of={})


# ── total_score ──────────────────────────────────────────────────────


def test_total_score_sums_with_decimal_half_steps() -> None:
    items = [
        _spec(score=Decimal("5")),
        _spec(score=Decimal("0.5")),
        _spec(score=Decimal("10")),
    ]
    assert total_score(items) == Decimal("15.5")


def test_total_score_of_empty_is_zero() -> None:
    assert total_score([]) == Decimal("0")
