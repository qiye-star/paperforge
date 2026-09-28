"""错题本状态转移（docs/plan/13 R15，签名照 §4.3 抄）。

入本时机（发布时 / 练习提交时）与「满分为 0 的题不参与」由调用方
（``jianti_adapters.teaching.mistakes_repository``）负责——本模块只回答「给定当前状态与
这一次做对/做错，新状态是什么」，不知道也不需要知道自己是被谁调用的。零 IO。
"""

from __future__ import annotations

from dataclasses import dataclass, replace
from datetime import datetime
from decimal import Decimal
from typing import Final
from uuid import UUID

from jianti_domains.enums import MistakeSource

#: 得分率 **<** 该阈值算错（docs/plan/13 全局约束）。
MISTAKE_RATE_THRESHOLD: Final = Decimal("0.6")
#: 连对几次算「已掌握」（同上）。
MASTERY_STREAK: Final = 2


@dataclass(frozen=True, slots=True)
class MistakeState:
    wrong_count: int
    correct_streak: int
    first_wrong_at: datetime
    last_wrong_at: datetime
    mastered_at: datetime | None
    source: MistakeSource
    source_id: UUID


def is_wrong(score: Decimal, max_score: Decimal) -> bool | None:
    """得分率 < ``MISTAKE_RATE_THRESHOLD`` 算错；``max_score ≤ 0`` 的题不参与判定，返回 ``None``。"""
    if max_score <= 0:
        return None
    return (score / max_score) < MISTAKE_RATE_THRESHOLD


def apply_outcome(
    current: MistakeState | None,
    *,
    wrong: bool,
    now: datetime,
    source: MistakeSource,
    source_id: UUID,
) -> MistakeState | None:
    """R15：返回新状态；``None`` = 不入本也不改（不在本且做对）。

    做错：不在本 → 新建（``wrong_count=1``、``correct_streak=0``）；在本 → ``wrong_count`` +1、
    ``last_wrong_at`` 更新、``first_wrong_at`` 不变、``correct_streak`` 清零、``mastered_at`` 清空
    （再错就回到未掌握）；``source``/``source_id`` 更新为这一次的来源。
    做对：不在本 → 不变（``None``）；已掌握 → 不变（原样返回）；未掌握 → ``correct_streak`` +1，
    到 ``MASTERY_STREAK`` → ``mastered_at = now``。
    """
    if wrong:
        if current is None:
            return MistakeState(
                wrong_count=1,
                correct_streak=0,
                first_wrong_at=now,
                last_wrong_at=now,
                mastered_at=None,
                source=source,
                source_id=source_id,
            )
        return replace(
            current,
            wrong_count=current.wrong_count + 1,
            correct_streak=0,
            last_wrong_at=now,
            mastered_at=None,
            source=source,
            source_id=source_id,
        )

    if current is None:
        return None
    if current.mastered_at is not None:
        return current
    streak = current.correct_streak + 1
    if streak >= MASTERY_STREAK:
        return replace(current, correct_streak=streak, mastered_at=now)
    return replace(current, correct_streak=streak)
