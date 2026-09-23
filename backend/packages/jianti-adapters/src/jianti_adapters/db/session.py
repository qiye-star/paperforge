"""每请求/每任务一个 AsyncSession 的工厂。

``jianti_api`` 的依赖注入（docs/rebuild/06）与 ``jianti_worker`` 的任务处理器
都通过 ``session_scope()`` 拿会话——一次性用完即走，异常时自动回滚，正常退出
时显式提交（不是隐式提交，避免"忘了 commit 但数据看起来还是进去了"这种因为
autocommit 而掩盖的 bug）。
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.engine import get_engine


def session_factory() -> async_sessionmaker[AsyncSession]:
    return async_sessionmaker(bind=get_engine(), expire_on_commit=False)


@asynccontextmanager
async def session_scope() -> AsyncIterator[AsyncSession]:
    """``async with session_scope() as session: ...``——正常退出提交，异常退出回滚。"""
    factory = session_factory()
    async with factory() as session:
        try:
            yield session
            await session.commit()
        except Exception:
            await session.rollback()
            raise
