"""错题本的数据库读写（docs/plan/13 R15，§4.4）。

本文件目前只有冻结签名的桩——``apply_mistake_outcomes`` 由 Task 8 实现（规则在
``jianti_domains.teaching.mistakes.apply_outcome``：得分率 < 0.6 入本 / 累计答错，做对累计连续做对、
到 2 即掌握）。
签名先在 Task 1 落地，是为了让发布（Task 7）与练习交卷（Task 8）两条调用链可以并行开发。
"""

from __future__ import annotations

from collections.abc import Sequence
from datetime import datetime
from decimal import Decimal
from uuid import UUID

from sqlalchemy.ext.asyncio import AsyncSession

from jianti_domains.enums import MistakeSource


async def apply_mistake_outcomes(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    student_id: UUID,
    outcomes: Sequence[tuple[UUID, Decimal, Decimal]],
    source: MistakeSource,
    source_id: UUID,
    now: datetime,
) -> None:
    """把一批 ``(question_id, score, max_score)`` 的判定结果落进错题本。

    桩：函数体 ``return None``，由 docs/plan/13 Task 8 实现。
    """
    return None
