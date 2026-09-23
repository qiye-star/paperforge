"""集成测试基础设施：连宿主 PostgreSQL 18.6 的独立 jianti_test / jianti_test_ddl 库

（docs/rebuild/04 §5 的决策：不用 testcontainers）。

## 建表方式

``alembic upgrade head``，每 session 一次——不是 ``Base.metadata.create_all()``。
后者只发出 metadata 上注册的东西，建出来的库**没有触发器、没有视图**，而那正是
本阶段的全部交付物；验收第 1 条字面就是"alembic upgrade head 在空库成功"，
create_all 测的是另一个不相干的东西。

## 隔离策略

外层事务 + SAVEPOINT，每个测试函数结束时整体回滚。本阶段要测的一切（行触发器、
即时 FK RESTRICT、唯一/部分唯一索引）都在事务内生效，比每测试 truncate 快得多。
``db_session`` 用 ``join_transaction_mode="create_savepoint"`` 绑定到外层连接的
事务上——即便被测代码调用 ``session.commit()``，也只释放 SAVEPOINT，不会真正提交，
外层事务在 teardown 时统一回滚。

## 环境变量

测试库 DSN 用 ``JIANTI_TEST_DATABASE_URL`` 环境变量，在这里用 ``os.environ.get``
读，**不做 Settings 字段**——加进 Settings 会被 deploy/.env.example ↔
Settings.model_fields 的 1:1 检查逼进部署模板，运行中的容器就会读到一个它不该
知道的变量。``jianti_core/config.py`` 里"禁止裸用 os.getenv"管的是应用代码，
tests/ 不是。

``ddl_dsn``（downgrade/upgrade 往返测试专用，见 test_migration.py）默认由
``JIANTI_TEST_DATABASE_URL`` 替换库名派生为 jianti_test_ddl，不需要单独设置。

未设置 ``JIANTI_TEST_DATABASE_URL`` 时整个 tests/integration/ 跳过，**不回退到
deploy/.env**——静默继承开发库凭据、意外把测试数据写进正在用的 jianti 库，
这个风险不可接受。

## 快速开始

::

    PW=$(grep -m1 '^POSTGRES_PASSWORD=' ../deploy/.env | cut -d= -f2-)
    export JIANTI_TEST_DATABASE_URL="postgresql+asyncpg://jianti:${PW}@localhost:5432/jianti_test"
    uv run pytest tests/integration -q
"""

from __future__ import annotations

import os
from collections.abc import AsyncIterator

import pytest
import pytest_asyncio
from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine, AsyncSession, create_async_engine

from tests.integration._seed import SeedFactory

_ALEMBIC_INI = "alembic.ini"
_TEST_DB_NAME = "jianti_test"
_TEST_DDL_DB_NAME = "jianti_test_ddl"


def _require_dsn() -> str:
    dsn = os.environ.get("JIANTI_TEST_DATABASE_URL")
    if not dsn:
        pytest.skip(
            "JIANTI_TEST_DATABASE_URL 未设置，跳过 tests/integration/。设置方法见本文件顶部的"
            " docstring，或直接：export JIANTI_TEST_DATABASE_URL="
            f"postgresql+asyncpg://jianti:<PASSWORD>@localhost:5432/{_TEST_DB_NAME}"
        )
    database = make_url(dsn).database
    if database != _TEST_DB_NAME:
        pytest.exit(
            f"JIANTI_TEST_DATABASE_URL 指向了数据库 {database!r}，只允许 {_TEST_DB_NAME!r}"
            "——防止测试跑到真实开发/生产库上。"
        )
    return dsn


@pytest.fixture(scope="session")
def pg_dsn() -> str:
    return _require_dsn()


@pytest.fixture(scope="session")
def ddl_dsn(pg_dsn: str) -> str:
    """只给 test_migration.py 的 downgrade/upgrade 往返测试用，独立于 jianti_test，

    避免频繁 DROP SCHEMA / upgrade head 弄脏其它测试依赖的库。
    """
    url = make_url(pg_dsn).set(database=_TEST_DDL_DB_NAME)
    return url.render_as_string(hide_password=False)


@pytest.fixture(scope="session")
def alembic_upgraded(pg_dsn: str) -> None:
    """同步 fixture，故意不用 async def——Alembic 的异步 env.py 内部调用

    ``asyncio.run()``，如果这个 fixture 本身已经跑在一个事件循环里会直接炸。
    在任何异步 fixture 启动事件循环之前，用同步方式把 schema 建好即可绕开。
    """
    cfg = Config(_ALEMBIC_INI)
    cfg.set_main_option("sqlalchemy.url", pg_dsn)
    command.upgrade(cfg, "head")


@pytest_asyncio.fixture(scope="session", loop_scope="session")
async def db_engine(pg_dsn: str, alembic_upgraded: None) -> AsyncIterator[AsyncEngine]:
    engine = create_async_engine(pg_dsn)
    try:
        yield engine
    finally:
        await engine.dispose()


@pytest_asyncio.fixture(loop_scope="session")
async def db_connection(db_engine: AsyncEngine) -> AsyncIterator[AsyncConnection]:
    """每个测试一条连接、一个外层事务，teardown 时整体回滚——测试之间互不污染。"""
    async with db_engine.connect() as connection:
        trans = await connection.begin()
        try:
            yield connection
        finally:
            await trans.rollback()


@pytest_asyncio.fixture(loop_scope="session")
async def db_session(db_connection: AsyncConnection) -> AsyncIterator[AsyncSession]:
    """绑定到 db_connection 的外层事务上，用 SAVEPOINT 承接被测代码自己的 commit。"""
    async with AsyncSession(
        bind=db_connection, join_transaction_mode="create_savepoint", expire_on_commit=False
    ) as session:
        yield session


@pytest_asyncio.fixture(loop_scope="session")
async def catalog_conn(db_engine: AsyncEngine) -> AsyncIterator[AsyncConnection]:
    """独立于 db_session 的只读连接，专门查 information_schema / pg_catalog——

    这类查询关心的是迁移建出来的 schema 本身（列类型、约束、索引），不是某个
    测试写入的行数据，不需要参与那个会被回滚的事务。
    """
    async with db_engine.connect() as connection:
        await connection.execution_options(isolation_level="AUTOCOMMIT")
        yield connection


@pytest_asyncio.fixture(loop_scope="session")
async def seed(db_session: AsyncSession) -> SeedFactory:
    return SeedFactory(db_session)
