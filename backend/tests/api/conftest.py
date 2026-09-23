"""tests/api/ 共用夹具：内存 SQLite 引擎 + 覆盖过 ``get_session`` 的 httpx ASGI 客户端。

只建 identity 的三张表（tenants/users/tenant_members）——这批测试只探鉴权链路，
不需要其余 37 张业务表（旧测试"只建被测模块需要的那几张表"的约定，见 backend/tests/CLAUDE.md）。

**写路径不在这里测**：``upsert_user()`` 用 ``postgresql.insert().on_conflict_do_update()``，
是 Postgres 方言专属 SQL，SQLite 引擎编译不出来。所以这里只覆盖 ``/auth/exchange`` 之外
不需要写用户表的端点（``/auth/me``、``/platform/tenants``，以及鉴权链路本身的 401/404）；
``/auth/exchange`` 与 ``/auth/refresh`` 的真实写入留给 tests/integration/test_user_sync.py
打真实 Postgres。
"""

from __future__ import annotations

import time
from collections.abc import AsyncIterator, Callable, Iterator
from typing import Any, NamedTuple, cast

import jwt as pyjwt
import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient
from sqlalchemy import Table
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from jianti_adapters.auth import jwks as jwks_module
from jianti_adapters.auth.jwks import _CachedKeys
from jianti_adapters.db.base import Base
from jianti_adapters.db.enums import (
    MembershipRole,
    MembershipStatus,
    QuestionStatus,
    QuestionType,
    TenantKind,
    TenantStatus,
    UserPool,
    UserStatus,
)
from jianti_adapters.db.models.bank import Question, QuestionAsset
from jianti_adapters.db.models.identity import Tenant, TenantMember, User
from jianti_adapters.db.models.ingestion import Document, DocumentSection, Page
from jianti_adapters.db.models.teaching import Student, Submission, SubmissionAnswer
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_api.deps import get_session, storage
from jianti_api.main import app
from jianti_core.config import settings
from jianti_core.time import now
from tests.unit._rsa_fixture import jwks_document, sign

ISSUER = "https://casdoor.test"
TEACHER_AUD = "jianti-teacher"
OPS_AUD = "jianti-admin-ops"
BIZ_ORG = "jianti-biz"
OPS_ORG = "jianti-ops"


@pytest.fixture(autouse=True)
def _configure_casdoor_settings(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """把 Casdoor 设置指向这批测试自己的哨兵值，不依赖真实部署配置。"""
    monkeypatch.setattr(settings, "casdoor_issuer", ISSUER)
    monkeypatch.setattr(settings, "casdoor_client_id_teacher", TEACHER_AUD)
    monkeypatch.setattr(settings, "casdoor_client_id_student", "")
    monkeypatch.setattr(settings, "casdoor_client_id_admin", "")
    monkeypatch.setattr(settings, "casdoor_client_id_admin_ops", OPS_AUD)
    monkeypatch.setattr(settings, "casdoor_org_biz", BIZ_ORG)
    monkeypatch.setattr(settings, "casdoor_org_ops", OPS_ORG)

    # 把测试的 RSA 公钥直接塞进 JWKS 单例，不走网络。每个测试都重置一次，
    # 避免上一个测试留下的缓存状态（fetch_count、TTL 时间戳）漏到下一个测试里。
    jwks_module.reset_jwks_cache()
    cache = jwks_module.get_jwks_cache()
    key_set = pyjwt.PyJWKSet.from_dict(jwks_document())
    cache._cached = _CachedKeys(
        keys={key.key_id: key for key in key_set.keys if key.key_id},
        fetched_at_epoch=now().timestamp(),
    )
    yield
    jwks_module.reset_jwks_cache()


MintTokenFn = Callable[..., str]


@pytest.fixture
def mint_token() -> MintTokenFn:
    """签一个自定义 claims 的测试 token。默认值构造一个有效的业务池教师 token，

    调用方通过关键字覆盖任意字段（比如 ``mint_token(organization=OPS_ORG, audience=OPS_AUD)``
    造一个运营 token）。
    """

    def _mint(
        *,
        sub: str = "u-teacher-demo",
        organization: str = BIZ_ORG,
        audience: str = TEACHER_AUD,
        expired: bool = False,
    ) -> str:
        # expired=True：签发时间退到两小时前，exp = iat + 3600 自然落在过去。
        issued = int(time.time()) - (7200 if expired else 0)
        return sign(
            {
                "sub": sub,
                "iss": ISSUER,
                "aud": audience,
                "iat": issued,
                "exp": issued + 3600,
                "owner": organization,
                "name": sub,
            }
        )

    return _mint


#: ``tenants`` 表的 ``uq_tenants_platform_singleton`` 是用 ``postgresql_where=...`` 声明的
#: **偏 Postgres** 局部唯一索引（只约束 kind='platform' 那一行全库唯一）。``postgresql_where``
#: 只在编译到 PostgreSQL 方言时生效；SQLAlchemy 给 SQLite 建表时会把它降级成一个**没有 WHERE
#: 子句的普通唯一索引**，导致整张表的 kind 列全局唯一——两个 kind='school' 的租户都插不进去。
#: 这是纯粹的 SQLite 测试替身问题（真实的局部唯一约束由 tests/integration/test_constraints.py
#: 打真实 Postgres 验证），不是产品代码的 bug，不该为了凑 SQLite 去改 identity.py 的模型定义，
#: 所以在这里从测试用的 Table 对象上摘掉这一条索引即可。
#:
#: ``question_assets`` 的 ``uq_question_assets_question_id_option_key`` 是完全同款的陷阱——
#: 同样是 ``postgresql_where=text("option_key IS NOT NULL")`` 声明的局部唯一索引，SQLite 会把
#: 它降级成无条件唯一索引，导致两个 ``option_key IS NULL`` 的资产插不进去。06 的存储层测试
#: 第一次用到 question_assets 表，撞上同一个坑，按同一个办法处理。
_SQLITE_INCOMPATIBLE_INDEXES = {
    "uq_tenants_platform_singleton",
    "uq_question_assets_question_id_option_key",
}


def _discard_sqlite_incompatible_indexes(table: Table) -> list[Any]:
    removed = [idx for idx in table.indexes if idx.name in _SQLITE_INCOMPATIBLE_INDEXES]
    for index in removed:
        table.indexes.discard(index)
    return removed


@pytest_asyncio.fixture(loop_scope="session")
async def db_engine() -> AsyncIterator[AsyncEngine]:
    """每个测试一个全新的内存 SQLite 引擎（StaticPool 让所有连接共享同一个 :memory: 库）。"""
    engine = create_async_engine(
        "sqlite+aiosqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False}
    )
    # mypy 眼里 declarative 类的 __table__ 只是 FromClause（Table 的父类型），
    # 但运行时这里必然是真正的 Table——都是普通 ORM 模型，不是 join/subquery。
    tenants_table = cast(Table, Tenant.__table__)
    users_table = cast(Table, User.__table__)
    tenant_members_table = cast(Table, TenantMember.__table__)
    documents_table = cast(Table, Document.__table__)
    document_sections_table = cast(Table, DocumentSection.__table__)
    questions_table = cast(Table, Question.__table__)
    # 06 存储层：/files 的 ACL 与确认上传路由需要的表。question_assets 承载 GC 的引用集，
    # students/submissions/submission_answers 是 SubmissionKey ACL 分支要查的三张表。
    pages_table = cast(Table, Page.__table__)
    question_assets_table = cast(Table, QuestionAsset.__table__)
    students_table = cast(Table, Student.__table__)
    submissions_table = cast(Table, Submission.__table__)
    submission_answers_table = cast(Table, SubmissionAnswer.__table__)

    # ``*_table.indexes`` 是各自 ``__table__`` 上的共享可变集合——跨整个测试进程只有这一份，
    # tests/unit 和 tests/integration 用的是同一个对象。摘掉索引建表之后**必须原样放回去**，
    # 否则残留的"少一个索引"状态会在同一次 pytest 运行里污染后面才跑到的
    # tests/integration/test_migration.py::test_autogenerate_produces_no_diff——它拿
    # Base.metadata 和真实 Postgres 的 schema 比对，会把这次摘除误判成一次真实的 schema 漂移。
    # 这个坑是实测出来的：整仓一起跑 `pytest` 时会复现，分开跑两个目录不会。
    removed_indexes = _discard_sqlite_incompatible_indexes(
        tenants_table
    ) + _discard_sqlite_incompatible_indexes(question_assets_table)
    try:
        async with engine.begin() as conn:
            await conn.run_sync(
                Base.metadata.create_all,
                tables=[
                    tenants_table,
                    users_table,
                    tenant_members_table,
                    documents_table,
                    document_sections_table,
                    questions_table,
                    pages_table,
                    question_assets_table,
                    students_table,
                    submissions_table,
                    submission_answers_table,
                ],
            )
        yield engine
    finally:
        await engine.dispose()
        tenants_table.indexes.update(
            idx for idx in removed_indexes if idx.name == "uq_tenants_platform_singleton"
        )
        question_assets_table.indexes.update(
            idx for idx in removed_indexes if idx.name == "uq_question_assets_question_id_option_key"
        )


@pytest_asyncio.fixture(loop_scope="session")
async def session_factory(db_engine: AsyncEngine) -> async_sessionmaker[AsyncSession]:
    return async_sessionmaker(bind=db_engine, expire_on_commit=False)


@pytest_asyncio.fixture(loop_scope="session")
async def memory_storage() -> InMemoryStorage:
    """``storage`` 依赖覆盖成这个实例——跟 ``get_session`` 的覆盖方式一致

    （``jianti_adapters.storage.factory.get_storage()`` 需要真实 S3 凭据，测试不应该
    依赖本机是否配置了 MinIO）。测试函数想直接摆弄底层对象（预置一个已上传的文件、
    确认拒绝后对象确实消失）时也请求这个 fixture，跟 ``client`` 共用同一个实例。
    """
    return InMemoryStorage()


@pytest_asyncio.fixture(loop_scope="session")
async def client(
    session_factory: async_sessionmaker[AsyncSession], memory_storage: InMemoryStorage
) -> AsyncIterator[AsyncClient]:
    """httpx ASGI 客户端，``get_session``/``storage`` 依赖被覆盖成指向内存 SQLite / 内存对象存储。

    路径不带 ``/api`` 前缀——那个前缀只在经 nginx 反代时由 ``root_path`` 语义剥离
    （见 jianti_api/main.py 的说明），直接 ASGI 调用时路由本来就注册在裸路径上。
    """

    async def _override_get_session() -> AsyncIterator[AsyncSession]:
        async with session_factory() as session:
            yield session
            await session.commit()

    async def _override_storage() -> InMemoryStorage:
        return memory_storage

    app.dependency_overrides[get_session] = _override_get_session
    app.dependency_overrides[storage] = _override_storage
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as async_client:
        yield async_client
    app.dependency_overrides.pop(get_session, None)
    app.dependency_overrides.pop(storage, None)


class SeededTeacher(NamedTuple):
    user: User
    home_tenant: Tenant
    other_tenant: Tenant


@pytest_asyncio.fixture(loop_scope="session")
async def seeded_teacher(session_factory: async_sessionmaker[AsyncSession]) -> SeededTeacher:
    """两个学校租户 + 一个只属于其中一个的教师——跨租户 404 验收要的正是这份数据形状。"""
    async with session_factory() as session:
        home = Tenant(name="示例一中", kind=TenantKind.SCHOOL, status=TenantStatus.ACTIVE)
        other = Tenant(name="示例二中", kind=TenantKind.SCHOOL, status=TenantStatus.ACTIVE)
        session.add_all([home, other])
        await session.flush()

        user = User(
            casdoor_id="u-teacher-demo",
            email="teacher@example.com",
            display_name="示例教师",
            pool=UserPool.BIZ,
            status=UserStatus.ACTIVE,
        )
        session.add(user)
        await session.flush()

        session.add(
            TenantMember(
                tenant_id=home.id,
                user_id=user.id,
                role=MembershipRole.TEACHER,
                status=MembershipStatus.ACTIVE,
            )
        )
        await session.commit()
        return SeededTeacher(user=user, home_tenant=home, other_tenant=other)


class SeededQuestions(NamedTuple):
    document: Document
    other_document: Document
    questions: list[Question]
    other_question: Question


@pytest_asyncio.fixture(loop_scope="session")
async def seeded_questions(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> SeededQuestions:
    """一份原卷 + 一个分节 + 三道题（home_tenant），外加另一租户的一份原卷 + 一道题——

    ``listQuestions``/``getQuestion``/``getDocument`` 的分页、排序、跨租户 404 都用这份数据。
    """
    async with session_factory() as session:
        document = Document(
            tenant_id=seeded_teacher.home_tenant.id,
            name="示例试卷",
            mime_type="application/pdf",
            page_count=1,
        )
        other_document = Document(
            tenant_id=seeded_teacher.other_tenant.id,
            name="他校试卷",
            mime_type="application/pdf",
            page_count=1,
        )
        session.add_all([document, other_document])
        await session.flush()

        section = DocumentSection(
            tenant_id=seeded_teacher.home_tenant.id, document_id=document.id, ordinal=1, label="第一节"
        )
        other_section = DocumentSection(
            tenant_id=seeded_teacher.other_tenant.id,
            document_id=other_document.id,
            ordinal=1,
            label="第一节",
        )
        session.add_all([section, other_section])
        await session.flush()

        bbox = {"x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0}
        questions = [
            Question(
                tenant_id=seeded_teacher.home_tenant.id,
                document_id=document.id,
                section_id=section.id,
                number=str(i),
                type=QuestionType.SINGLE,
                stem=f"题目 {i}",
                page_number=1,
                bbox=bbox,
                status=QuestionStatus.APPROVED,
            )
            for i in range(1, 4)
        ]
        other_question = Question(
            tenant_id=seeded_teacher.other_tenant.id,
            document_id=other_document.id,
            section_id=other_section.id,
            number="1",
            type=QuestionType.SINGLE,
            stem="他校题目",
            page_number=1,
            bbox=bbox,
            status=QuestionStatus.APPROVED,
        )
        session.add_all([*questions, other_question])
        await session.commit()
        return SeededQuestions(
            document=document,
            other_document=other_document,
            questions=questions,
            other_question=other_question,
        )
