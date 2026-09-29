"""作业交后重练的纯规则（docs/plan/13c，R2/R5/R6/R8/R9）。零 IO。

- ``unlock_state``：重练现在能不能开。三个条件同时满足：老师开着 ∧ 学生已交卷 ∧ 答案已公布（按老师选的策略、
  针对这名学生自己的提交）。任一不满足给出 ``reason``。
- ``pick_swaps``：换题模式下给每道原题挑替换题；挑不到就退回原题。随机源可注入，测试可复现。
- ``retry_score``：答对题数 / 题数（不按原卷分值加权，R9）。
"""

from __future__ import annotations

import random
from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Final, Literal
from uuid import UUID

from jianti_domains.enums import RetryReveal, SubmissionStatus

UnlockReason = Literal["disabled", "not_submitted", "not_revealed"]

#: 还没交卷的两个状态；其余状态（``submitted`` 起）都算「已交过」。
_NOT_SUBMITTED: Final = frozenset({SubmissionStatus.ASSIGNED, SubmissionStatus.IN_PROGRESS})


@dataclass(frozen=True, slots=True)
class UnlockState:
    unlocked: bool
    reason: UnlockReason | None = None
    #: 预计公布时刻：只有 ``after_due`` 且作业有截止时间时才给得出；其余为 ``None``（要等老师发布）。
    reveal_at: datetime | None = None


def unlock_state(
    *,
    enabled: bool,
    status: SubmissionStatus,
    policy: RetryReveal,
    due_at: datetime | None,
    now: datetime,
) -> UnlockState:
    """R2/R5/R6。``after_due`` 且没有截止时间按 ``after_published`` 处理。"""
    if not enabled:
        return UnlockState(False, "disabled")
    if status in _NOT_SUBMITTED:
        return UnlockState(False, "not_submitted")
    if policy is RetryReveal.AFTER_SUBMIT:
        return UnlockState(True)
    if policy is RetryReveal.AFTER_DUE and due_at is not None:
        if now >= due_at:
            return UnlockState(True)
        return UnlockState(False, "not_revealed", due_at)
    # after_published，或没有截止时间的 after_due
    if status is SubmissionStatus.PUBLISHED:
        return UnlockState(True)
    return UnlockState(False, "not_revealed")


# ── 换题 ─────────────────────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class QuestionRef:
    question_id: UUID
    type: str
    tags: frozenset[str] = frozenset()
    #: 变式题指向它的来源题（``questions.parent_question_id``）。
    parent_id: UUID | None = None


@dataclass(frozen=True, slots=True)
class Pick:
    original_id: UUID
    question_id: UUID
    #: ``False`` = 没有可换的题，退回了原题（R8③）。
    swapped: bool


def pick_swaps(
    originals: Sequence[QuestionRef],
    candidates: Sequence[QuestionRef],
    used: Collection[UUID],
    rng: random.Random,
) -> list[Pick]:
    """R8：每道原题依次挑替换题，一个候选在一次练习里最多用一次。

    优先级：①以这道原题为来源的变式（且同题型）；②同题型且至少共享一个标签；其中**没用过的**（``used`` =
    这名学生在这份作业的历次重练里已经见过的替换题）优先于用过的；都没有 → 退回原题。候选不含作业自己的题
    （调用方保证）。
    """
    taken: set[UUID] = set()
    used_set = set(used)
    picks: list[Pick] = []
    for original in originals:
        variants = [
            c
            for c in candidates
            if c.parent_id == original.question_id and c.type == original.type and c.question_id not in taken
        ]
        related = [
            c
            for c in candidates
            if c.type == original.type
            and c.question_id not in taken
            and c.parent_id != original.question_id
            and original.tags & c.tags
        ]
        chosen: QuestionRef | None = None
        for tier in (
            [c for c in variants if c.question_id not in used_set],
            [c for c in related if c.question_id not in used_set],
            variants,
            related,
        ):
            if tier:
                chosen = rng.choice(tier)
                break
        if chosen is None:
            picks.append(Pick(original.question_id, original.question_id, False))
        else:
            taken.add(chosen.question_id)
            picks.append(Pick(original.question_id, chosen.question_id, True))
    return picks


# ── 计分 ─────────────────────────────────────────────────────────────────────


def retry_score(results: Sequence[Mapping[str, Any]]) -> tuple[int, int]:
    """``(答对题数, 总题数)``。``correct`` 为 ``None``（还没自判）的题算没答对，但仍计入总数。"""
    correct = sum(1 for item in results if item.get("correct") is True)
    return correct, len(results)


__all__ = [
    "Pick",
    "QuestionRef",
    "UnlockReason",
    "UnlockState",
    "pick_swaps",
    "retry_score",
    "unlock_state",
]
