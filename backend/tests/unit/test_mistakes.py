"""``jianti_domains.teaching.mistakes``（docs/plan/13 Task 2 Step 1）。"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from decimal import Decimal
from uuid import uuid4

from jianti_domains.enums import MistakeSource
from jianti_domains.teaching.mistakes import MASTERY_STREAK, MistakeState, apply_outcome, is_wrong

FIRST_WRONG = datetime(2026, 9, 1, 8, 0, tzinfo=UTC)
NOW = datetime(2026, 9, 28, 12, 0, tzinfo=UTC)
SOURCE_ID = uuid4()


def _state(**overrides: object) -> MistakeState:
    defaults: dict[str, object] = {
        "wrong_count": 1,
        "correct_streak": 0,
        "first_wrong_at": FIRST_WRONG,
        "last_wrong_at": FIRST_WRONG,
        "mastered_at": None,
        "source": MistakeSource.ASSIGNMENT,
        "source_id": SOURCE_ID,
    }
    defaults.update(overrides)
    return MistakeState(**defaults)  # type: ignore[arg-type]


# ── is_wrong ─────────────────────────────────────────────────────────────


def test_is_wrong_just_below_threshold_is_wrong() -> None:
    max_score = Decimal("10")
    assert is_wrong(Decimal("0.59") * max_score, max_score) is True


def test_is_wrong_at_threshold_is_not_wrong() -> None:
    max_score = Decimal("10")
    assert is_wrong(Decimal("0.6") * max_score, max_score) is False


def test_is_wrong_zero_max_score_does_not_participate() -> None:
    assert is_wrong(Decimal("0"), Decimal("0")) is None


# ── apply_outcome：做错 ────────────────────────────────────────────────


def test_apply_outcome_wrong_not_in_book_creates_entry() -> None:
    result = apply_outcome(
        None, wrong=True, now=NOW, source=MistakeSource.ASSIGNMENT, source_id=SOURCE_ID
    )
    assert result == MistakeState(
        wrong_count=1,
        correct_streak=0,
        first_wrong_at=NOW,
        last_wrong_at=NOW,
        mastered_at=None,
        source=MistakeSource.ASSIGNMENT,
        source_id=SOURCE_ID,
    )


def test_apply_outcome_wrong_in_book_increments_and_clears_mastery() -> None:
    current = _state(wrong_count=2, correct_streak=1, mastered_at=NOW - timedelta(days=1))
    new_source_id = uuid4()
    result = apply_outcome(
        current, wrong=True, now=NOW, source=MistakeSource.PRACTICE, source_id=new_source_id
    )
    assert result is not None
    assert result.wrong_count == 3
    assert result.correct_streak == 0
    assert result.first_wrong_at == FIRST_WRONG  # 不变
    assert result.last_wrong_at == NOW  # 更新
    assert result.mastered_at is None  # 清空
    assert result.source is MistakeSource.PRACTICE
    assert result.source_id == new_source_id


# ── apply_outcome：做对 ────────────────────────────────────────────────


def test_apply_outcome_correct_not_in_book_is_noop() -> None:
    result = apply_outcome(None, wrong=False, now=NOW, source=MistakeSource.PRACTICE, source_id=SOURCE_ID)
    assert result is None


def test_apply_outcome_correct_twice_masters_on_second() -> None:
    assert MASTERY_STREAK == 2
    current = _state(correct_streak=0, mastered_at=None)

    first = apply_outcome(current, wrong=False, now=NOW, source=MistakeSource.PRACTICE, source_id=SOURCE_ID)
    assert first is not None
    assert first.correct_streak == 1
    assert first.mastered_at is None

    second = apply_outcome(first, wrong=False, now=NOW, source=MistakeSource.PRACTICE, source_id=SOURCE_ID)
    assert second is not None
    assert second.correct_streak == 2
    assert second.mastered_at == NOW


def test_apply_outcome_correct_when_already_mastered_is_unchanged() -> None:
    mastered_at = NOW - timedelta(days=3)
    current = _state(correct_streak=2, mastered_at=mastered_at)
    result = apply_outcome(current, wrong=False, now=NOW, source=MistakeSource.PRACTICE, source_id=SOURCE_ID)
    assert result == current
