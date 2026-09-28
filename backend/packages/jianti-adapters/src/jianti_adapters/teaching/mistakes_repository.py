"""错题本的数据库读写（docs/plan/13 R15，§4.4）。

规则在 ``jianti_domains.teaching.mistakes``（得分率 < 0.6 入本 / 累计答错，做对累计连续做对、到 2 即掌握，
再错回到未掌握）；这里只取数、落库。两条调用链：发布成绩（Task 7，
``source = assignment``，学生此刻才看得到分）与练习交卷（Task 8，``source = practice``）。

每条查询都同时带 ``tenant_id`` 与 ``student_id``——调用方已经经 ``require_current_student`` 解析出当前学生，
这里再按租户过滤一遍是深度防御。

``apply_mistake_outcomes`` 先 ``SELECT … FOR UPDATE`` 锁住本批已在本的行（SQLite 编译时静默丢弃这个子句），
同一名学生的两次落库（比如两份作业同时发布）对已有行串行化；两边**同时新建**同一道题的行会撞主键、后提交的
那个请求失败——一名学生同一时刻既在发布又在交练习、还恰好是同一道新错题，窗口极窄，重试即可。
"""

from __future__ import annotations

from collections.abc import Sequence
from datetime import datetime
from decimal import Decimal
from uuid import UUID

from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models.teaching import MistakeBook
from jianti_core.errors import NotFoundError
from jianti_domains.enums import MistakeSource
from jianti_domains.teaching.mistakes import MistakeState, apply_outcome, is_wrong


def _state(row: MistakeBook) -> MistakeState:
    return MistakeState(
        wrong_count=row.wrong_count,
        correct_streak=row.correct_streak,
        first_wrong_at=row.first_wrong_at,
        last_wrong_at=row.last_wrong_at,
        mastered_at=row.mastered_at,
        source=row.source,
        source_id=row.source_id,
    )


def _write(row: MistakeBook, state: MistakeState, *, now: datetime) -> None:
    row.wrong_count = state.wrong_count
    row.correct_streak = state.correct_streak
    row.first_wrong_at = state.first_wrong_at
    row.last_wrong_at = state.last_wrong_at
    row.mastered_at = state.mastered_at
    row.source = state.source
    row.source_id = state.source_id
    row.updated_at = now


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
    """把一批 ``(question_id, score, max_score)`` 的判定结果落进错题本（R15）。

    满分 ≤ 0 的题不参与；不在本且做对的题什么都不做；同一道题在一批里出现多次时按顺序逐次套用。
    只 flush、不提交——事务边界归调用方（发布 / 交卷各自的请求事务）。查询条数固定：锁已有行 1 条。
    """
    judged = [(question_id, is_wrong(score, max_score)) for question_id, score, max_score in outcomes]
    judged = [(question_id, wrong) for question_id, wrong in judged if wrong is not None]
    if not judged:
        return
    question_ids = list(dict.fromkeys(question_id for question_id, _ in judged))
    rows = await session.execute(
        select(MistakeBook)
        .where(
            MistakeBook.tenant_id == tenant_id,
            MistakeBook.student_id == student_id,
            MistakeBook.question_id.in_(question_ids),
        )
        .with_for_update()
    )
    existing: dict[UUID, MistakeBook] = {row.question_id: row for row in rows.scalars()}

    for question_id, wrong in judged:
        row = existing.get(question_id)
        state = apply_outcome(
            None if row is None else _state(row),
            wrong=bool(wrong),
            now=now,
            source=source,
            source_id=source_id,
        )
        if state is None:
            continue
        if row is None:
            row = MistakeBook(
                tenant_id=tenant_id, student_id=student_id, question_id=question_id, created_at=now
            )
            session.add(row)
            existing[question_id] = row
        _write(row, state, now=now)
    await session.flush()


async def list_mistakes(
    session: AsyncSession, *, tenant_id: UUID, student_id: UUID, include_mastered: bool
) -> list[MistakeBook]:
    """一名学生的错题，最近答错的在前（``last_wrong_at DESC``，再按题 id 稳定）。默认不含已掌握。"""
    stmt = select(MistakeBook).where(MistakeBook.tenant_id == tenant_id, MistakeBook.student_id == student_id)
    if not include_mastered:
        stmt = stmt.where(MistakeBook.mastered_at.is_(None))
    rows = await session.execute(stmt.order_by(MistakeBook.last_wrong_at.desc(), MistakeBook.question_id))
    return list(rows.scalars())


async def get_mistake(
    session: AsyncSession, *, tenant_id: UUID, student_id: UUID, question_id: UUID
) -> MistakeBook:
    """不在本（或是别的学生 / 别的租户的）→ ``NotFoundError``。"""
    row = (
        await session.execute(
            select(MistakeBook).where(
                MistakeBook.tenant_id == tenant_id,
                MistakeBook.student_id == student_id,
                MistakeBook.question_id == question_id,
            )
        )
    ).scalar_one_or_none()
    if row is None:
        raise NotFoundError()
    return row


async def remove_mistake(
    session: AsyncSession, *, tenant_id: UUID, student_id: UUID, question_id: UUID
) -> None:
    """学生手动「移除」= 删行（R15）；不在本 → ``NotFoundError``。以后再错会重新入本、从 1 次算起。"""
    result = await session.execute(
        delete(MistakeBook).where(
            MistakeBook.tenant_id == tenant_id,
            MistakeBook.student_id == student_id,
            MistakeBook.question_id == question_id,
        )
    )
    if getattr(result, "rowcount", 0) == 0:
        raise NotFoundError()


async def mark_mastered(
    session: AsyncSession, *, tenant_id: UUID, student_id: UUID, question_id: UUID, now: datetime
) -> MistakeBook:
    """学生手动「标记已掌握」= 置 ``mastered_at``（R15）；已掌握的保持原时刻（幂等）。

    不在本 → ``NotFoundError``。
    """
    row = await get_mistake(session, tenant_id=tenant_id, student_id=student_id, question_id=question_id)
    if row.mastered_at is None:
        row.mastered_at = now
        row.updated_at = now
        await session.flush()
    return row


__all__ = ["apply_mistake_outcomes", "get_mistake", "list_mistakes", "mark_mastered", "remove_mistake"]
