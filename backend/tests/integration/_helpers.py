"""集成测试的共用断言辅助。

PostgreSQL 的约束违例会中止整个事务——断言 IntegrityError 之后再断言任何东西
都会死于 InFailedSqlTransaction。``assert_violates`` 在一个 SAVEPOINT 里执行，
断言违反了指定约束，然后回滚到 SAVEPOINT，让外层的测试事务保持可用。
"""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

if TYPE_CHECKING:
    from sqlalchemy import Executable
    from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession


async def assert_violates(session: AsyncSession, stmt: Executable, *, constraint: str) -> None:
    """在嵌套事务（SAVEPOINT）里执行 stmt，断言它触发了名为 constraint 的约束违例。

    ``begin_nested()`` 不能当 context manager 用——违例发生后事务已经处于
    aborted 状态，若把异常吞在 ``with`` 块内部，退出时它会尝试 RELEASE SAVEPOINT
    （相当于 commit），在 aborted 事务上执行任何语句都会报
    ``InFailedSqlTransactionError``。改成手动 begin/rollback，无论块内发生什么，
    显式 ROLLBACK TO SAVEPOINT 都能让外层测试事务恢复可用。

    asyncpg 的异常被 SQLAlchemy 包了两层：``IntegrityError.orig`` 是 dbapi 包装器，
    真正携带 ``constraint_name`` 的 asyncpg 异常在 ``.orig.__cause__`` 上。
    """
    nested = await session.begin_nested()
    try:
        with pytest.raises(IntegrityError) as exc_info:
            await session.execute(stmt)
            await session.flush()
    finally:
        await nested.rollback()
    orig = exc_info.value.orig
    pg_error = getattr(orig, "__cause__", None) or orig
    actual_constraint = getattr(pg_error, "constraint_name", None)
    assert actual_constraint == constraint, (
        f"期望违反约束 {constraint!r}，实际违反 {actual_constraint!r}（原始异常: {pg_error!r}）"
    )


async def relation_exists(connection: AsyncConnection, name: str) -> bool:
    """表或视图是否存在——``to_regclass`` 对两者都适用，找不到返回 NULL。"""
    result = await connection.execute(text("SELECT to_regclass(:name) IS NOT NULL"), {"name": name})
    return bool(result.scalar())
