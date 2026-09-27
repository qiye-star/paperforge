"""``jianti_domains.papers.smart_fill``：智能补齐纯逻辑（docs/plan/12 Task 5，R16）。"""

from __future__ import annotations

from decimal import Decimal
from uuid import UUID

from jianti_domains.enums import QuestionType
from jianti_domains.papers.smart_fill import FillCandidate, FillSection, plan_smart_fill

SINGLE = QuestionType.SINGLE
ANSWER = QuestionType.ANSWER
MULTIPLE = QuestionType.MULTIPLE


def _section(
    id: str,
    types: set[QuestionType],
    score: str | int,
    seq: tuple[str | int, ...] = (),
    n: int = 0,
) -> FillSection:
    return FillSection(id, frozenset(types), Decimal(score), tuple(Decimal(x) for x in seq), n)


def _candidate(i: int, t: QuestionType) -> FillCandidate:
    return FillCandidate(UUID(int=i), t)


def test_fills_empty_sections_first_then_round_robin() -> None:
    plan = plan_smart_fill(
        sections=[_section("choice", {SINGLE}, 4, n=2), _section("answer", {ANSWER}, 10)],
        current_total=Decimal(8),
        target_total=Decimal(30),
        candidates=[
            _candidate(1, SINGLE),
            _candidate(2, SINGLE),
            _candidate(3, ANSWER),
            _candidate(4, ANSWER),
        ],
        max_additions=500,
    )
    assert [(a.section_id, a.score) for a in plan.additions] == [
        ("answer", Decimal(10)),
        ("choice", Decimal(4)),
        ("choice", Decimal(4)),
    ]
    assert (plan.total, plan.shortfall) == (Decimal(26), Decimal(4))
    # 30-8=22。第 1 轮：空板块 answer 先补 10（剩 12）→ choice 补 4（剩 8）。
    # 第 2 轮：answer 10 > 8 跳过 → choice 补 4（剩 4）。第 3 轮：answer 跳过；
    # choice 没有单选候选了 → 一整轮无进展，停。


def test_target_already_met_makes_no_additions() -> None:
    plan = plan_smart_fill(
        sections=[_section("choice", {SINGLE}, 4)],
        current_total=Decimal(30),
        target_total=Decimal(30),
        candidates=[_candidate(1, SINGLE)],
        max_additions=500,
    )
    assert plan.additions == ()
    assert plan.total == Decimal(30)
    assert plan.shortfall == Decimal(0)


def test_target_exceeded_still_makes_no_additions() -> None:
    plan = plan_smart_fill(
        sections=[_section("choice", {SINGLE}, 4)],
        current_total=Decimal(40),
        target_total=Decimal(30),
        candidates=[_candidate(1, SINGLE)],
        max_additions=500,
    )
    assert plan.additions == ()
    assert plan.shortfall == Decimal(0)


def test_not_enough_candidates_reports_shortfall() -> None:
    plan = plan_smart_fill(
        sections=[_section("choice", {SINGLE}, 4)],
        current_total=Decimal(0),
        target_total=Decimal(30),
        candidates=[_candidate(1, SINGLE), _candidate(2, SINGLE)],
        max_additions=500,
    )
    assert len(plan.additions) == 2
    assert plan.total == Decimal(8)
    assert plan.shortfall == Decimal(22)


def test_score_sequence_takes_effect_for_third_question() -> None:
    plan = plan_smart_fill(
        sections=[_section("choice", {SINGLE}, 4, seq=(2, 2, 6))],
        current_total=Decimal(0),
        target_total=Decimal(100),
        candidates=[
            _candidate(1, SINGLE),
            _candidate(2, SINGLE),
            _candidate(3, SINGLE),
            _candidate(4, SINGLE),
        ],
        max_additions=500,
    )
    assert [a.score for a in plan.additions] == [Decimal(2), Decimal(2), Decimal(6), Decimal(4)]


def test_score_larger_than_remaining_is_skipped_but_smaller_section_continues() -> None:
    plan = plan_smart_fill(
        sections=[_section("answer", {ANSWER}, 10), _section("choice", {SINGLE}, 4)],
        current_total=Decimal(0),
        target_total=Decimal(6),
        candidates=[_candidate(1, ANSWER), _candidate(2, SINGLE)],
        max_additions=500,
    )
    assert [(a.section_id, a.score) for a in plan.additions] == [("choice", Decimal(4))]
    assert plan.shortfall == Decimal(2)


def test_default_score_zero_section_never_fills() -> None:
    plan = plan_smart_fill(
        sections=[_section("free", {SINGLE}, 0)],
        current_total=Decimal(0),
        target_total=Decimal(30),
        candidates=[_candidate(1, SINGLE), _candidate(2, SINGLE)],
        max_additions=500,
    )
    assert plan.additions == ()
    assert plan.shortfall == Decimal(30)


def test_max_additions_truncates() -> None:
    plan = plan_smart_fill(
        sections=[_section("choice", {SINGLE}, 4)],
        current_total=Decimal(0),
        target_total=Decimal(100),
        candidates=[_candidate(i, SINGLE) for i in range(1, 10)],
        max_additions=2,
    )
    assert len(plan.additions) == 2


def test_candidates_taken_in_given_order() -> None:
    plan = plan_smart_fill(
        sections=[_section("choice", {SINGLE}, 4)],
        current_total=Decimal(0),
        target_total=Decimal(8),
        candidates=[_candidate(5, SINGLE), _candidate(1, SINGLE), _candidate(9, SINGLE)],
        max_additions=500,
    )
    assert [a.question_id for a in plan.additions] == [UUID(int=5), UUID(int=1)]


def test_same_candidate_never_enters_two_sections() -> None:
    plan = plan_smart_fill(
        sections=[_section("a", {SINGLE}, 4), _section("b", {SINGLE}, 4)],
        current_total=Decimal(0),
        target_total=Decimal(100),
        candidates=[_candidate(1, SINGLE)],
        max_additions=500,
    )
    assert len(plan.additions) == 1
    question_ids = [a.question_id for a in plan.additions]
    assert len(set(question_ids)) == len(question_ids)


def test_section_accepting_multiple_types_takes_first_matching_candidate() -> None:
    plan = plan_smart_fill(
        sections=[_section("mixed", {SINGLE, MULTIPLE}, 4)],
        current_total=Decimal(0),
        target_total=Decimal(8),
        candidates=[_candidate(1, MULTIPLE), _candidate(2, SINGLE)],
        max_additions=500,
    )
    assert [a.question_id for a in plan.additions] == [UUID(int=1), UUID(int=2)]
