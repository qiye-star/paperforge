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
from typing import Any
from uuid import UUID

import pytest
import pytest_asyncio
from alembic import command
from alembic.config import Config
from sqlalchemy import text
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine, AsyncSession, create_async_engine
from sqlalchemy.pool import NullPool

from jianti_adapters.db.models import Document, DocumentJob, Tenant, TenantSettings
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


# ── committed_engine / committed_tenant：真实多连接并发测试专用 ────────────
#
# db_session/db_connection 是「外层事务 + SAVEPOINT，测试结束整体回滚」——对绝大多数
# 集成测试这是正确且快得多的隔离方式，但它有一个结构性代价：第二条连接看不见第一条连接
# 未提交事务里的数据。stage 08 T11 的 test_claim_concurrency.py 恰恰要测「五个不同连接
# 同时对同一批行跑 SELECT ... FOR UPDATE SKIP LOCKED / pg_advisory_xact_lock」，如果几个
# worker 的 session 全部绑定在同一条 db_connection 上，PostgreSQL 的行锁会退化成「同一条
# 连接内的自锁」——不会有任何竞争，claim_job 就算把咨询锁整个删掉，测试也会照样绿灯。
# 一个测不出任何东西却永远通过的测试比没有测试更糟，所以这两个 fixture 单独给「真的需要
# 多条连接」的测试用，不复用 db_session。


class CommittedTenantFactory:
    """建数据 → 提交 → 交给测试 → teardown 按 FK 依赖顺序删掉自己建的那些租户的全部行。

    每个方法各自开一个短事务并在 ``async with session.begin(): ...`` 退出时提交——这样
    ``committed_tenant.tenant(...)``/``committed_tenant.queued_job(...)`` 返回时，数据
    已经真正落盘，任何一条使用 ``committed_engine`` 开的独立连接都能立刻看到它。

    ``tenant()`` 同时建好 ``tenants`` 与 ``tenant_settings`` 两行（``claim_job`` 的容量/
    暂停判定读的是后者），关键字参数按名字自动分流到两张表各自的列上，
    ``committed_tenant.tenant(extraction_concurrency=3)`` 这种写法因此不需要调用方
    知道 ``extraction_concurrency`` 实际落在哪张表。``queued_job()`` 直接返回
    ``document_id``（不是 ``DocumentJob`` 整行）——``claim_job(session, document_id,
    ...)`` 的第二个参数就是它，测试拿到手不需要再取一次 ``.document_id``。

    不 TRUNCATE、不 DROP SCHEMA：同一次 pytest 运行里 session 级的 ``db_engine`` 还持有
    这个库，粗暴清库会打断别的测试。清理边界用 ``tenant_id``——每张业务表都有
    ``tenant_id``（``tests/unit/test_tenant_coverage.py`` 强制这一条），按本 fixture
    自己记下的 ``tenant_ids`` 扫一遍在结构上是穷举安全的；``users`` 表没有
    ``tenant_id``（业务池用户可以兼任多校），但当前两个工厂方法都不创建用户
    （``documents``/``document_jobs`` 的 ``created_by``/无创建者字段本身可空），
    ``user_ids`` 留空即为 no-op，为将来若加一个 ``.user()`` 方法预留了清理钩子而不是
    假装这张表不存在。
    """

    #: 每个方法各自的默认值只覆盖测试真正会用到的列——照抄 tests/integration/_seed.py
    #: 的「默认值全部填合法，只暴露测试关心的覆盖参数」原则。
    _TENANT_SETTINGS_FIELDS = frozenset(
        {
            "teacher_mode",
            "selected_model_profile_id",
            "extraction_concurrency",
            "extraction_paused",
            "extraction_pause_reason",
            "extraction_paused_at",
            "extraction_failure_streak",
            "preferred_region",
            "preferred_textbook",
            "preferred_grades",
        }
    )

    #: 删除顺序尊重 RESTRICT 外键（tenants/tenant_members 都是 RESTRICT，不能反过来）。
    #: 每条语句都是静态字面量，不用 f-string 拼表名（ruff S608 同款理由，见
    #: alembic/versions/0002_invariants.py 的模块 docstring）。
    _CLEANUP_TENANT_SCOPED_SQL = (
        # 11 阶段 Task 9：变式同键并发测试建的运行与候选（``variation_runs.tenant_id`` 对 tenants 是
        # RESTRICT，必须在删租户之前删；候选随运行 CASCADE，这里显式先删更清楚）。
        text("DELETE FROM variation_candidates WHERE tenant_id = ANY(:ids)"),
        text("DELETE FROM variation_runs WHERE tenant_id = ANY(:ids)"),
        # 11 阶段 Task 6：question_folders 并发测试建的根级文件夹。删在 questions 之前——
        # questions.folder_id 是 ON DELETE SET NULL 不阻塞，但顺序上先删依赖方更清楚。
        text("DELETE FROM question_folders WHERE tenant_id = ANY(:ids)"),
        # 题目删掉时 question_tags / question_assets 随之 CASCADE。
        text("DELETE FROM questions WHERE tenant_id = ANY(:ids)"),
        # 12 阶段 Task 3：paper_folders 并发/非空删除测试建的试卷与文件夹。papers 先删——
        # paper_items 对 papers 是 CASCADE，本任务未建 paper_items 行，纯粹图顺序清晰。
        # paper_folders 自引用 RESTRICT，单条按 tenant_id 过滤的 DELETE 语句内自洽（同一
        # 语句删掉的父子行互不挡道，同 question_folders 那行的道理）。
        text("DELETE FROM papers WHERE tenant_id = ANY(:ids)"),
        text("DELETE FROM paper_folders WHERE tenant_id = ANY(:ids)"),
        # 11 阶段 Task 10：变式采用测试挂上的标签与可选标签目录（两张表对 tenants 都是 RESTRICT）。
        text("DELETE FROM tags WHERE tenant_id = ANY(:ids)"),
        text("DELETE FROM tag_catalog WHERE tenant_id = ANY(:ids)"),
        text("DELETE FROM extraction_runs WHERE tenant_id = ANY(:ids)"),
        text("DELETE FROM document_jobs WHERE tenant_id = ANY(:ids)"),
        text("DELETE FROM document_sections WHERE tenant_id = ANY(:ids)"),
        text("DELETE FROM pages WHERE tenant_id = ANY(:ids)"),
        text("DELETE FROM documents WHERE tenant_id = ANY(:ids)"),
        text("DELETE FROM tenant_settings WHERE tenant_id = ANY(:ids)"),
        # 11 阶段 Task 9：变式并发测试的租户级模型配置（``tenant_settings`` 指向它是 SET NULL，删在它之后）。
        text("DELETE FROM model_profiles WHERE tenant_id = ANY(:ids)"),
        text("DELETE FROM tenant_members WHERE tenant_id = ANY(:ids)"),
    )
    _CLEANUP_USERS_SQL = text("DELETE FROM users WHERE id = ANY(:ids)")
    _CLEANUP_TENANTS_SQL = text("DELETE FROM tenants WHERE id = ANY(:ids)")

    def __init__(self, engine: AsyncEngine) -> None:
        self._engine = engine
        self._tenant_ids: list[UUID] = []
        self._user_ids: list[UUID] = []

    async def tenant(self, **overrides: Any) -> Tenant:
        settings_overrides = {
            key: overrides.pop(key) for key in list(overrides) if key in self._TENANT_SETTINGS_FIELDS
        }
        defaults: dict[str, Any] = {"name": "并发测试租户", "kind": "personal", "status": "active"}
        defaults.update(overrides)
        async with AsyncSession(self._engine, expire_on_commit=False) as session, session.begin():
            tenant_row = Tenant(**defaults)
            session.add(tenant_row)
            await session.flush()
            session.add(TenantSettings(tenant_id=tenant_row.id, **settings_overrides))
        self._tenant_ids.append(tenant_row.id)
        return tenant_row

    async def queued_job(self, tenant: Tenant, **overrides: Any) -> UUID:
        job_overrides: dict[str, Any] = {"status": "queued", "attempt": 0}
        job_overrides.update(overrides)
        async with AsyncSession(self._engine, expire_on_commit=False) as session, session.begin():
            document_row = Document(
                tenant_id=tenant.id,
                name="并发测试文档",
                mime_type="application/pdf",
                status="reviewing",
                page_count=1,
            )
            session.add(document_row)
            await session.flush()
            session.add(DocumentJob(document_id=document_row.id, tenant_id=tenant.id, **job_overrides))
        return document_row.id

    async def _cleanup(self) -> None:
        if not self._tenant_ids:
            return
        async with self._engine.connect() as connection:
            await connection.execution_options(isolation_level="AUTOCOMMIT")
            for statement in self._CLEANUP_TENANT_SCOPED_SQL:
                await connection.execute(statement, {"ids": self._tenant_ids})
            if self._user_ids:
                await connection.execute(self._CLEANUP_USERS_SQL, {"ids": self._user_ids})
            await connection.execute(self._CLEANUP_TENANTS_SQL, {"ids": self._tenant_ids})


@pytest_asyncio.fixture(loop_scope="session")
async def committed_engine(pg_dsn: str, alembic_upgraded: None) -> AsyncIterator[AsyncEngine]:
    """真正提交的引擎，只给需要多连接并发的测试用（``SKIP LOCKED`` / 咨询锁）。

    ``NullPool`` 是必需的、不是偏好：默认池会把多个协程复用到少数几条连接上，行锁于是
    变成同一条连接内的自锁，测试会在"其实是串行"的情况下绿掉——一个测不出任何东西却
    永远通过的测试比没有测试更糟。每次 ``AsyncSession(committed_engine)`` 都因此拿到
    一条独立的物理连接，与 PostgreSQL 真实的多客户端并发完全一致。
    """
    engine = create_async_engine(pg_dsn, poolclass=NullPool)
    try:
        yield engine
    finally:
        await engine.dispose()


@pytest_asyncio.fixture(loop_scope="session")
async def committed_tenant(committed_engine: AsyncEngine) -> AsyncIterator[CommittedTenantFactory]:
    """见 ``CommittedTenantFactory`` docstring。"""
    factory = CommittedTenantFactory(committed_engine)
    try:
        yield factory
    finally:
        await factory._cleanup()
