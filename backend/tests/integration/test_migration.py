"""迁移本身的验收（docs/rebuild/04 验收清单条目 1-3, 5）：

1. ``alembic upgrade head`` 在空库成功
2. ``alembic downgrade base`` 能完整回滚（含触发器与视图）
3. downgrade 之后再 upgrade 一次仍然成功（幂等性）
4. ``alembic revision --autogenerate`` 产出空迁移（模型与迁移无漂移）

全部跑在 jianti_test_ddl 上，不碰 jianti_test——downgrade base 要 DROP 掉全部
40 张表，跟其它测试共用一个库风险太大。这几个测试改变整个 schema 的生命周期，
不适合用 tests/integration/conftest.py 的"外层事务回滚"隔离模式，所以不依赖
db_session/seed。

前三个测试是**同步**函数、直接用 asyncpg 做查询——不是疏忽：``alembic.command.upgrade/
downgrade`` 内部会调用 env.py 的 ``asyncio.run()``，如果测试函数本身是
``async def``（跑在 pytest-asyncio 管理的事件循环里），会直接炸
"asyncio.run() cannot be called from a running event loop"（同样的道理见
conftest.py 的 ``alembic_upgraded`` fixture）。sqlalchemy 没装 psycopg 之类的同步
驱动（见 docs/rebuild/04 §4 的取舍），所以查询也不能用 ``sa.create_engine()``，
直接用 asyncpg 的同步入口 ``asyncio.run(...)`` 包一层。

最后一个测试（autogenerate 对比）只需要只读反射，不涉及 command.upgrade/downgrade，
可以安全地用异步引擎 + ``AsyncConnection.run_sync()``（和 alembic/env.py 同一个技巧）
跑 Alembic 的同步反射 API。
"""

from __future__ import annotations

import asyncio
from collections.abc import Coroutine
from typing import Any

import asyncpg
from alembic import command
from alembic.autogenerate import compare_metadata
from alembic.config import Config
from alembic.runtime.migration import MigrationContext
from sqlalchemy import Connection
from sqlalchemy.ext.asyncio import create_async_engine

import jianti_adapters.db.models  # noqa: F401 -- 注册全部 40 张表
from jianti_adapters.db.base import Base

_ALEMBIC_INI = "alembic.ini"
_EXCLUDED_TABLES = frozenset({"document_integrity", "document_section_integrity"})


def _cfg(ddl_dsn: str) -> Config:
    cfg = Config(_ALEMBIC_INI)
    cfg.set_main_option("sqlalchemy.url", ddl_dsn)
    return cfg


def _asyncpg_dsn(dsn: str) -> str:
    return dsn.replace("postgresql+asyncpg://", "postgresql://")


def _run[T](coro: Coroutine[Any, Any, T]) -> T:
    return asyncio.run(coro)


def _reset_schema(dsn: str) -> None:
    async def _do() -> None:
        conn = await asyncpg.connect(_asyncpg_dsn(dsn))
        try:
            await conn.execute("DROP SCHEMA public CASCADE")
            await conn.execute("CREATE SCHEMA public")
        finally:
            await conn.close()

    _run(_do())


def _list_tables(dsn: str) -> set[str]:
    async def _do() -> set[str]:
        conn = await asyncpg.connect(_asyncpg_dsn(dsn))
        try:
            rows = await conn.fetch("SELECT tablename FROM pg_tables WHERE schemaname = 'public'")
            return {r["tablename"] for r in rows}
        finally:
            await conn.close()

    return _run(_do())


def _count_functions(dsn: str) -> int:
    async def _do() -> int:
        conn = await asyncpg.connect(_asyncpg_dsn(dsn))
        try:
            value = await conn.fetchval(
                "SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace "
                "WHERE n.nspname = 'public' AND p.proname IN "
                "('enforce_approved_is_reviewed', 'unapprove_questions_on_document_failure')"
            )
            return int(value)
        finally:
            await conn.close()

    return _run(_do())


def _count_views(dsn: str) -> int:
    async def _do() -> int:
        conn = await asyncpg.connect(_asyncpg_dsn(dsn))
        try:
            value = await conn.fetchval(
                "SELECT count(*) FROM information_schema.views WHERE table_schema = 'public'"
            )
            return int(value)
        finally:
            await conn.close()

    return _run(_do())


def test_upgrade_head_creates_expected_tables(ddl_dsn: str) -> None:
    _reset_schema(ddl_dsn)
    command.upgrade(_cfg(ddl_dsn), "head")

    table_names = _list_tables(ddl_dsn)
    expected = set(Base.metadata.tables) | {"alembic_version"}
    assert table_names == expected


def test_downgrade_base_drops_triggers_functions_and_views(ddl_dsn: str) -> None:
    command.downgrade(_cfg(ddl_dsn), "base")

    # alembic_version 本身是 Alembic 的版本记账表，downgrade base 只清空它的行
    # （回到"没有任何迁移已应用"的状态），不会连这张记账表自己也删掉——这是 Alembic
    # 的标准行为，不是本项目迁移写漏了。
    assert _list_tables(ddl_dsn) == {"alembic_version"}, "downgrade base 之后除记账表外不应残留任何表"
    assert _count_functions(ddl_dsn) == 0, "downgrade base 之后不应残留任何触发器函数"
    assert _count_views(ddl_dsn) == 0, "downgrade base 之后不应残留任何视图"


def test_upgrade_after_downgrade_succeeds(ddl_dsn: str) -> None:
    """downgrade base 已经在上一个测试里跑过；这里验证再次 upgrade head 依然成功——

    是本文件三个迁移测试组合起来验证 docs/rebuild/04 验收清单条目 2 的完整闭环。
    """
    command.upgrade(_cfg(ddl_dsn), "head")

    table_names = _list_tables(ddl_dsn)
    expected = set(Base.metadata.tables) | {"alembic_version"}
    assert table_names == expected


def _include_object(obj: Any, name: str | None, type_: str, reflected: bool, compare_to: Any) -> bool:
    if type_ == "table" and name in _EXCLUDED_TABLES:
        return False
    return True


def _compare(sync_conn: Connection) -> list[Any]:
    context = MigrationContext.configure(
        sync_conn,
        opts={
            "include_object": _include_object,
            "compare_type": True,
            # 模型层禁止 server_default（test_timestamp_columns），而给已有行的 NOT NULL 新列加列的迁移
            # （0019 join_code_enabled、0020 retry_*、0021 is_default/sort_order）必须带 server_default，
            # 所以这里不比对它，只比对类型 / 可空 / 约束 / 索引。
            "compare_server_default": False,
        },
    )
    diff: list[Any] = compare_metadata(context, Base.metadata)
    return diff


async def test_autogenerate_produces_no_diff(ddl_dsn: str) -> None:
    """比文档验收命令（生成文件→grep→删掉）更好：用

    ``alembic.autogenerate.compare_metadata`` 在进程内比对，不写文件、可重复。
    这里用异步引擎 + run_sync 而不是 command.upgrade 那套同步 asyncpg 包装——
    比对是纯读操作，不涉及 asyncio.run() 嵌套的问题，直接复用现成的异步基础设施更简单。
    """
    engine = create_async_engine(ddl_dsn)
    try:
        async with engine.connect() as conn:
            diff = await conn.run_sync(_compare)
    finally:
        await engine.dispose()
    assert diff == [], f"模型与迁移有漂移: {diff}"
