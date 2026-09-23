"""jianti_domains.bank.dedupe 的单元测试。

从 db/bootstrap.ts 的题号去重修复语句移植（docs/rebuild/04 §4.6 第 21 条），
R6：这是故障知识的沉淀，不是历史垃圾。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import UTC, datetime
from uuid import UUID, uuid4

import pytest

from jianti_domains.bank.dedupe import duplicate_rank_key, merge_duplicates, pick_keeper


@dataclass(frozen=True, slots=True)
class FakeCandidate:
    id: UUID = field(default_factory=uuid4)
    has_custom_bbox: bool = False
    status: str = "pending"
    page_number: int = 1
    confidence: float = 0.5
    created_at: datetime = field(default_factory=lambda: datetime(2024, 1, 1, tzinfo=UTC))
    answer: str = ""
    analysis: str = ""
    score: float = 0.0
    tag_ids: frozenset[UUID] = field(default_factory=frozenset)


def test_pick_keeper_prefers_custom_bbox() -> None:
    default_bbox = FakeCandidate(has_custom_bbox=False, confidence=0.9)
    custom_bbox = FakeCandidate(has_custom_bbox=True, confidence=0.1)
    assert pick_keeper([default_bbox, custom_bbox]) is custom_bbox


def test_pick_keeper_prefers_approved_status() -> None:
    approved = FakeCandidate(status="approved")
    pending = FakeCandidate(status="pending")
    assert pick_keeper([pending, approved]) is approved


def test_pick_keeper_prefers_needs_attention_over_other_statuses() -> None:
    needs_attention = FakeCandidate(status="needs_attention")
    other = FakeCandidate(status="pending")
    assert pick_keeper([other, needs_attention]) is needs_attention


def test_pick_keeper_custom_bbox_prefers_earlier_page() -> None:
    later = FakeCandidate(has_custom_bbox=True, page_number=5)
    earlier = FakeCandidate(has_custom_bbox=True, page_number=1)
    assert pick_keeper([later, earlier]) is earlier


def test_pick_keeper_default_bbox_prefers_later_page() -> None:
    """没框选过的重复，页码降序——和「有框选」分支反着走（原实现注释的用意）。"""
    later = FakeCandidate(has_custom_bbox=False, page_number=5)
    earlier = FakeCandidate(has_custom_bbox=False, page_number=1)
    assert pick_keeper([later, earlier]) is later


def test_pick_keeper_prefers_higher_confidence() -> None:
    high = FakeCandidate(confidence=0.95)
    low = FakeCandidate(confidence=0.2)
    assert pick_keeper([low, high]) is high


def test_pick_keeper_prefers_earlier_created_at_as_tiebreak() -> None:
    earlier = FakeCandidate(created_at=datetime(2024, 1, 1, tzinfo=UTC))
    later = FakeCandidate(created_at=datetime(2024, 6, 1, tzinfo=UTC))
    assert pick_keeper([later, earlier]) is earlier


def test_pick_keeper_empty_raises() -> None:
    with pytest.raises(ValueError, match="candidates"):
        pick_keeper([])


def test_duplicate_rank_key_full_priority_order() -> None:
    """完整优先级链条：bbox > status > page(方向随 bbox) > confidence > created_at。"""
    best = FakeCandidate(
        has_custom_bbox=True,
        status="approved",
        page_number=1,
        confidence=0.99,
        created_at=datetime(2020, 1, 1, tzinfo=UTC),
    )
    worst = FakeCandidate(
        has_custom_bbox=False,
        status="pending",
        page_number=99,
        confidence=0.01,
        created_at=datetime(2030, 1, 1, tzinfo=UTC),
    )
    assert duplicate_rank_key(best) < duplicate_rank_key(worst)
    assert pick_keeper([worst, best]) is best


def test_merge_duplicates_fills_empty_answer_with_longest_loser() -> None:
    keep = FakeCandidate(answer="", analysis="", score=0.0)
    loser_short = FakeCandidate(answer="A", analysis="", score=0.0)
    loser_long = FakeCandidate(answer="A longer answer", analysis="", score=0.0)
    result = merge_duplicates(keep, [loser_short, loser_long])
    assert result.answer == "A longer answer"


def test_merge_duplicates_keeps_non_empty_keep_answer() -> None:
    keep = FakeCandidate(answer="original")
    loser = FakeCandidate(answer="a much longer replacement answer")
    result = merge_duplicates(keep, [loser])
    assert result.answer == "original"


def test_merge_duplicates_takes_max_score() -> None:
    keep = FakeCandidate(score=3.0)
    loser1 = FakeCandidate(score=7.5)
    loser2 = FakeCandidate(score=2.0)
    result = merge_duplicates(keep, [loser1, loser2])
    assert result.score == 7.5


def test_merge_duplicates_unions_tags() -> None:
    tag_a, tag_b, tag_c = uuid4(), uuid4(), uuid4()
    keep = FakeCandidate(tag_ids=frozenset({tag_a}))
    loser1 = FakeCandidate(tag_ids=frozenset({tag_b}))
    loser2 = FakeCandidate(tag_ids=frozenset({tag_b, tag_c}))
    result = merge_duplicates(keep, [loser1, loser2])
    assert result.tag_ids == frozenset({tag_a, tag_b, tag_c})


def test_merge_duplicates_with_no_losers_returns_keep_values() -> None:
    keep = FakeCandidate(answer="a", analysis="b", score=1.0, tag_ids=frozenset({uuid4()}))
    result = merge_duplicates(keep, [])
    assert result.answer == "a"
    assert result.analysis == "b"
    assert result.score == 1.0
    assert result.tag_ids == keep.tag_ids


def test_merge_duplicates_empty_answer_with_no_non_empty_losers_stays_empty() -> None:
    keep = FakeCandidate(answer="")
    loser = FakeCandidate(answer="")
    result = merge_duplicates(keep, [loser])
    assert result.answer == ""
