# ruff: noqa: S311
"""``jianti_domains.teaching.retry``（docs/plan/13c T2）。"""

from __future__ import annotations

import random
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest

from jianti_domains.enums import RetryReveal, SubmissionStatus
from jianti_domains.teaching.retry import QuestionRef, pick_swaps, retry_score, unlock_state

NOW = datetime(2026, 9, 29, 12, 0, tzinfo=UTC)
S = SubmissionStatus
R = RetryReveal


def _state(
    status: SubmissionStatus, policy: RetryReveal, *, due: datetime | None = None, enabled: bool = True
):
    return unlock_state(enabled=enabled, status=status, policy=policy, due_at=due, now=NOW)


def test_disabled_wins_over_everything() -> None:
    state = _state(S.PUBLISHED, R.AFTER_SUBMIT, enabled=False)
    assert (state.unlocked, state.reason) == (False, "disabled")


@pytest.mark.parametrize("status", [S.ASSIGNED, S.IN_PROGRESS])
@pytest.mark.parametrize("policy", list(R))
def test_not_submitted_never_unlocks(status: SubmissionStatus, policy: RetryReveal) -> None:
    state = _state(status, policy)
    assert (state.unlocked, state.reason) == (False, "not_submitted")


@pytest.mark.parametrize("status", [S.SUBMITTED, S.AI_GRADING, S.AI_GRADED, S.REVIEWED, S.PUBLISHED])
def test_after_submit_unlocks_once_submitted(status: SubmissionStatus) -> None:
    assert _state(status, R.AFTER_SUBMIT).unlocked is True


def test_after_due_waits_for_the_deadline() -> None:
    later = NOW + timedelta(hours=2)
    waiting = _state(S.REVIEWED, R.AFTER_DUE, due=later)
    assert (waiting.unlocked, waiting.reason, waiting.reveal_at) == (False, "not_revealed", later)
    assert _state(S.REVIEWED, R.AFTER_DUE, due=NOW).unlocked is True  # 恰好到点
    assert _state(S.SUBMITTED, R.AFTER_DUE, due=NOW - timedelta(days=1)).unlocked is True


def test_after_due_without_deadline_behaves_like_after_published() -> None:
    assert _state(S.REVIEWED, R.AFTER_DUE).reason == "not_revealed"
    assert _state(S.REVIEWED, R.AFTER_DUE).reveal_at is None
    assert _state(S.PUBLISHED, R.AFTER_DUE).unlocked is True


@pytest.mark.parametrize("status", [S.SUBMITTED, S.AI_GRADING, S.AI_GRADED, S.REVIEWED])
def test_after_published_waits_for_own_publish(status: SubmissionStatus) -> None:
    state = _state(status, R.AFTER_PUBLISHED)
    assert (state.unlocked, state.reason) == (False, "not_revealed")
    assert _state(S.PUBLISHED, R.AFTER_PUBLISHED).unlocked is True


# ── 换题 ─────────────────────────────────────────────────────────────────────


def _ref(kind: str = "single", tags: tuple[str, ...] = (), parent=None) -> QuestionRef:
    return QuestionRef(uuid4(), kind, frozenset(tags), parent)


def test_prefers_variant_then_same_tag_then_falls_back_to_original() -> None:
    original = _ref(tags=("函数",))
    variant = _ref(parent=original.question_id)
    related = _ref(tags=("函数", "图像"))
    other_type = _ref("fill", tags=("函数",))
    unrelated = _ref(tags=("几何",))
    rng = random.Random(1)

    assert (
        pick_swaps([original], [related, variant, other_type, unrelated], (), rng)[0].question_id
        == variant.question_id
    )
    assert (
        pick_swaps([original], [related, other_type, unrelated], (), rng)[0].question_id
        == related.question_id
    )
    fallback = pick_swaps([original], [other_type, unrelated], (), rng)[0]
    assert (fallback.question_id, fallback.swapped) == (original.question_id, False)


def test_a_candidate_is_used_at_most_once_per_session() -> None:
    first, second = _ref(tags=("a",)), _ref(tags=("a",))
    only = _ref(tags=("a",))
    picks = pick_swaps([first, second], [only], (), random.Random(0))
    assert [p.swapped for p in picks] == [True, False]
    assert picks[1].question_id == second.question_id


def test_unused_candidates_are_preferred_over_previously_seen_ones() -> None:
    original = _ref(tags=("a",))
    seen, fresh = _ref(tags=("a",)), _ref(tags=("a",))
    for seed in range(20):
        pick = pick_swaps([original], [seen, fresh], {seen.question_id}, random.Random(seed))[0]
        assert pick.question_id == fresh.question_id
    # 都见过就允许重复，而不是退回原题
    again = pick_swaps([original], [seen], {seen.question_id}, random.Random(0))[0]
    assert (again.question_id, again.swapped) == (seen.question_id, True)


def test_same_seed_gives_same_picks() -> None:
    original = _ref(tags=("a",))
    pool = [_ref(tags=("a",)) for _ in range(6)]
    assert pick_swaps([original], pool, (), random.Random(7)) == pick_swaps(
        [original], pool, (), random.Random(7)
    )


# ── 计分 ─────────────────────────────────────────────────────────────────────


def test_retry_score_counts_correct_over_total() -> None:
    results = [{"correct": True}, {"correct": False}, {"correct": None}, {"correct": True}]
    assert retry_score(results) == (2, 4)
    assert retry_score([]) == (0, 0)
