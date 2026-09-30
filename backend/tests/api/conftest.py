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
from uuid import UUID

import jwt as pyjwt
import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient
from pydantic import SecretStr
from sqlalchemy import Table, select
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from jianti_adapters.auth import jwks as jwks_module
from jianti_adapters.auth.jwks import _CachedKeys
from jianti_adapters.db.base import Base
from jianti_adapters.db.enums import (
    ClassTeacherRole,
    MembershipRole,
    MembershipStatus,
    QuestionStatus,
    QuestionType,
    TenantKind,
    TenantStatus,
    UserPool,
    UserStatus,
)
from jianti_adapters.db.models.bank import (
    MaterialAsset,
    Question,
    QuestionAsset,
    QuestionExtractionVariant,
    QuestionFolder,
    QuestionMaterial,
    QuestionMergeGroup,
    QuestionRegion,
    QuestionTag,
    QuestionTagSuggestion,
    Tag,
    TagCatalog,
    VariationCandidate,
    VariationRun,
)
from jianti_adapters.db.models.billing import ModelProfile, TenantQuota, TenantSettings, UsageRecord
from jianti_adapters.db.models.identity import AuditLog, Invitation, Tenant, TenantMember, User
from jianti_adapters.db.models.ingestion import (
    AnswerImport,
    Document,
    DocumentImage,
    DocumentJob,
    DocumentSection,
    ExtractionRun,
    Page,
)
from jianti_adapters.db.models.papers import Paper, PaperFolder, PaperItem, PaperPresetVersion, PaperTemplate
from jianti_adapters.db.models.teaching import (
    Assignment,
    AssignmentClass,
    AssignmentItem,
    ClassStudent,
    ClassTeacher,
    CommentTemplate,
    GradingRun,
    MistakeBook,
    PracticeSession,
    Student,
    Submission,
    SubmissionAnswer,
    SubmissionScore,
    TeachingClass,
)
from jianti_adapters.models.config import load_model_gateway_config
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


@pytest.fixture(autouse=True)
def _configure_model_key_encryption_secret(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """07 起：``jianti_adapters.models.config.load_model_gateway_config()`` 在密钥缺失/

    过短时大声 ``ValueError``（进程启动期配置错误，不是业务 422）。测试环境没有真实
    ``deploy/.env``，不设置这个哨兵值的话，任何触碰 ``/models`` 的测试都会在
    ``encrypt_secret``/``decrypt_secret`` 这一步炸掉——不是被测代码的 bug。
    """
    monkeypatch.setattr(
        settings, "model_key_encryption_secret", SecretStr("test-only-encryption-secret-32chars")
    )
    load_model_gateway_config.cache_clear()
    yield
    load_model_gateway_config.cache_clear()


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
#:
#: ``model_profiles`` 的两条 ``uq_model_profiles_tenant_id_..._display_name_*``（07 阶段，
#: 迁移 0004）是第三例——``created_by IS NULL`` / ``IS NOT NULL`` 分别圈出 platform/tenant
#: scope 与 personal scope 两个互不重叠的子集，各自要求组合唯一。同一个降级问题，同一个办法。
#:
#: ``documents`` 的 ``ix_documents_tenant_id_checksum``（10 阶段 Task 1B，迁移 0007）是第四例
#: ——``postgresql_where=text("status <> 'failed'")`` 排除掉失败行，让同一份 PDF 在 ``failed``
#: 之后能重传建新行。它名字以 ``ix_`` 开头、不是 ``uq_``，是唯一一条由普通索引升级来的
#: （``docs/plan/10-教师端-导入与审核-实施计划.md`` 按旧名登记，改名会让那份文档失真），
#: 但降级行为与上面三条完全一样：SQLite 会把部分条件丢掉、把它变成无条件的唯一索引，于是
#: ``test_create_document_failed_does_not_dedup`` 那样同 checksum 的先 failed 行 + 后重传行
#: 就插不进去了。同一个办法处理。
_SQLITE_INCOMPATIBLE_INDEXES = {
    "uq_tenants_platform_singleton",
    "uq_question_assets_question_id_option_key",
    "uq_model_profiles_tenant_id_display_name_shared",
    "uq_model_profiles_tenant_id_created_by_display_name",
    "ix_documents_tenant_id_checksum",
    # 阶段 14（迁移 0021）：两条部分唯一索引，谓词分别是 status='pending' / is_default AND scope='platform'，
    # 降级成无条件唯一索引后会让「多条非 pending 邀请」「多条 is_default=false 的模型」插不进去。同一个办法。
    "uq_invitations_tenant_id_email_pending",
    "uq_model_profiles_platform_default",
}


def _discard_sqlite_incompatible_indexes(table: Table) -> list[Any]:
    removed = [idx for idx in table.indexes if idx.name in _SQLITE_INCOMPATIBLE_INDEXES]
    for index in removed:
        table.indexes.discard(index)
    return removed


def _restore_sqlite_incompatible_indexes(removed_indexes: list[Any]) -> None:
    """把 ``_discard_sqlite_incompatible_indexes`` 摘掉的索引原样放回各自的 ``Table.indexes``。

    按 ``idx.table`` 分组还原，而不是每加一张表就手写一段按名字匹配的 ``update(...)``——
    07 阶段在 ``uq_tenants_platform_singleton``/``uq_question_assets_question_id_option_key``
    之外再添两条 model_profiles 的部分唯一索引后，硬编码的写法会变成四段几乎相同的样板，
    且每次新增都要记得同步改这里，忘改的后果是索引"还原"了却挂在错的表对象上——
    因为不同测试模块各自 import 同一个 ``Table.__table__``，共享同一份可变 ``indexes`` 集合。
    """
    by_table: dict[Table, list[Any]] = {}
    for index in removed_indexes:
        by_table.setdefault(index.table, []).append(index)
    for table, indexes in by_table.items():
        table.indexes.update(indexes)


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
    # 10 阶段 Task 2：``confirmPageUpload`` 的下游检查要读 question_regions（判断该页是否
    # 已有框选数据），锁页 409 的 API 测试需要往这张表里种一行。
    question_regions_table = cast(Table, QuestionRegion.__table__)
    students_table = cast(Table, Student.__table__)
    submissions_table = cast(Table, Submission.__table__)
    submission_answers_table = cast(Table, SubmissionAnswer.__table__)
    # 07 模型网关：/models、/usage、/platform/model-profiles 与 /platform/.../quotas 需要的四张表。
    model_profiles_table = cast(Table, ModelProfile.__table__)
    usage_records_table = cast(Table, UsageRecord.__table__)
    tenant_quotas_table = cast(Table, TenantQuota.__table__)
    tenant_settings_table = cast(Table, TenantSettings.__table__)
    # 08 异步任务管道：/documents/{id}/queue、/documents/{id}/events、
    # /documents/{id}/progress、/queue/* 需要的两张表——document_jobs 的两条
    # CheckConstraint（processing_has_lease/retry_wait_has_next_attempt）是普通 CHECK
    # 约束（不是 postgresql_where 局部唯一索引），SQLite 原生支持，不需要摘除。
    #
    # extraction_runs 起初被漏掉了（终审复核 deferred minor 11）：``enqueue_document_
    # extraction()`` 会给每一页写一行 extraction_runs 占位（T15 修复轮 1 的 CRITICAL
    # 修复——多页文档必须有逐页的 run 行才能走到 review_ready），但这批测试的种子数据
    # 清一色是单页文档，所以那条写入路径在 HTTP 这一层**一次都没被执行过**；真要加一条
    # 多页的 API 测试，报出来的会是一句莫名其妙的 ``no such table``，而不是一条真正的
    # 断言失败。它的 ``ix_extraction_runs_active_leases`` 是 ``postgresql_where`` 的
    # **非唯一**局部索引——SQLite 把它降级成一个无条件的普通索引，普通索引不构成任何
    # 约束，所以不像上面 _SQLITE_INCOMPATIBLE_INDEXES 里那四条局部**唯一**索引那样需要
    # 摘除（那四条降级之后会变成真实存在的、错误的唯一约束）。它的
    # ``running_has_lease`` 同样是普通 CHECK，SQLite 原生支持。
    document_jobs_table = cast(Table, DocumentJob.__table__)
    extraction_runs_table = cast(Table, ExtractionRun.__table__)
    # 10 阶段 Task 3：``QuestionOut.tags`` 冻结字段落地后，``listQuestions``/``getQuestion``
    # 每个响应都要多查一次 ``question_tags ⋈ tags``（Task 3 的标签加载，见
    # routers/questions.py::load_question_tags）。这两张表此前从未被 api 这批测试
    # 用到过——不建的话，连既有的 test_questions.py / test_pagination_contract.py 都会
    # 变成 ``no such table: question_tags`` 的 500，而不是断言失败。
    # ``tags`` 的 ``UniqueConstraint(tenant_id, name)`` 是无条件的普通唯一约束，
    # ``question_tags`` 是纯复合主键，两者都没有 postgresql_where，不需要进
    # _SQLITE_INCOMPATIBLE_INDEXES。
    tags_table = cast(Table, Tag.__table__)
    question_tags_table = cast(Table, QuestionTag.__table__)
    # 10 阶段 Task 5B：答案卷补充导入的三个端点要读写 ``answer_imports``（导入行本身，
    # 两个索引都是无条件的普通索引，不需要进 _SQLITE_INCOMPATIBLE_INDEXES）。
    # 它 FK 的两张 documents 行由 seeded_questions 提供。
    answer_imports_table = cast(Table, AnswerImport.__table__)
    # 10 阶段 Task 6：``GET /documents/{id}/review`` 要按题读 ``question_extraction_variants``
    # （双路一致性 agreement / field_diff / answer_source）。它的
    # ``UniqueConstraint(question_id, source)`` 是无条件的普通唯一约束，不需要摘除。
    question_extraction_variants_table = cast(Table, QuestionExtractionVariant.__table__)
    # 10d §四：审核组合按题读「AI 建议」，采纳/忽略端点读写它。``UniqueConstraint(question_id,
    # name)`` 是无条件的普通唯一约束，不需要摘除。
    question_tag_suggestions_table = cast(Table, QuestionTagSuggestion.__table__)
    # 10d §三：``questions.material_id`` 外键指向它，建 questions 必须连它一起建。
    question_materials_table = cast(Table, QuestionMaterial.__table__)
    # 10e §2.1：待绑定图片与材料的图。两张表都只有无条件的普通唯一约束 / 普通索引，不需要摘除；
    # ``question_regions`` 的删除端点（``deleteQuestionAsset``/``deleteDocumentMaterial``）会顺手更新
    # ``document_images``，所以建它是所有 api 测试的前提，不只是 10e 的那几条。
    document_images_table = cast(Table, DocumentImage.__table__)
    material_assets_table = cast(Table, MaterialAsset.__table__)
    # 10f §4.2：``questions.merge_group_id`` 指向它，``listQuestions`` 的「只返回卡片」谓词也要查它。
    question_merge_groups_table = cast(Table, QuestionMergeGroup.__table__)
    # 11 阶段 Task 6：``/question-folders`` 三个端点 + ``questions.folder_id`` 外键。索引
    # ``ix_question_folders_tenant_id_parent_id`` 是无条件的普通（非唯一）索引，不需要进
    # _SQLITE_INCOMPATIBLE_INDEXES。
    question_folders_table = cast(Table, QuestionFolder.__table__)
    # 11 阶段 Task 7：``GET /bank/overview`` 的 ``stats.papers`` 数 ``papers``（``papers.folder_id`` 指向
    # ``paper_folders``，建它必须连带建）；``tag_catalog`` 是变式可用标签的自定义目录（Task 9 读）；
    # ``variation_runs``/``variation_candidates`` 让「候选题不出现在题库与组卷选题里」能插一行候选再查
    # （Task 9 的变式端点也要它们）。四张表的约束 / 索引都是无条件的，不需要进 _SQLITE_INCOMPATIBLE_INDEXES。
    tag_catalog_table = cast(Table, TagCatalog.__table__)
    paper_folders_table = cast(Table, PaperFolder.__table__)
    papers_table = cast(Table, Paper.__table__)
    variation_runs_table = cast(Table, VariationRun.__table__)
    variation_candidates_table = cast(Table, VariationCandidate.__table__)
    # 12 阶段 Task 1：组卷端点要读写 paper_items（题目/顺序/分值/板块）与 paper_templates
    # （我的模板）；assignments 是 R10 `paper_assigned` 删除校验要查的表——它的 `class_id`/
    # `student_id` 外键目标表（teaching_classes/students 之外的 assignment_classes 等）本阶段
    # 不需要建：SQLite 默认不校验外键，`assignments.paper_id` 才是这里真正用得到的那一条。
    paper_items_table = cast(Table, PaperItem.__table__)
    paper_templates_table = cast(Table, PaperTemplate.__table__)
    assignments_table = cast(Table, Assignment.__table__)
    # 13 阶段 Task 1：作业闭环的其余九张表（班级 / 任教 / 在班 / 作业班级 / 作业题目快照 / 评分 /
    # 批改运行 / 错题本 / 练习）。约束都是无条件的普通唯一 / 复合主键 / 普通 CHECK，外加两条
    # ``postgresql_where`` 部分索引：``ix_grading_runs_lease_expires_at_running`` 非唯一，降级成普通索引无害；
    # ``students`` 的 ``uq_students_tenant_id_user_id``（``WHERE user_id IS NOT NULL``）降级成无条件唯一索引后
    # 语义仍然等价——SQLite 的唯一索引把 NULL 视为互不相同，多条未关联账号的学生照样插得进去，
    # 所以两条都不需要进 _SQLITE_INCOMPATIBLE_INDEXES。
    teaching_classes_table = cast(Table, TeachingClass.__table__)
    class_teachers_table = cast(Table, ClassTeacher.__table__)
    class_students_table = cast(Table, ClassStudent.__table__)
    assignment_classes_table = cast(Table, AssignmentClass.__table__)
    assignment_items_table = cast(Table, AssignmentItem.__table__)
    submission_scores_table = cast(Table, SubmissionScore.__table__)
    grading_runs_table = cast(Table, GradingRun.__table__)
    mistake_book_table = cast(Table, MistakeBook.__table__)
    practice_sessions_table = cast(Table, PracticeSession.__table__)
    # 13 追加需求「评语模板」：``/comment-templates``。唯一约束 ``(owner_id, kind, text)`` 与索引
    # 都是无条件的，不需要进 _SQLITE_INCOMPATIBLE_INDEXES。
    comment_templates_table = cast(Table, CommentTemplate.__table__)
    # 14 阶段（迁移 0021）：邀请 / 审计 / 预设版本三张新表。invitations 的部分唯一索引已进
    # _SQLITE_INCOMPATIBLE_INDEXES 并在下面摘除；audit_logs 的 ``created_at DESC`` 表达式索引 SQLite 支持。
    invitations_table = cast(Table, Invitation.__table__)
    audit_logs_table = cast(Table, AuditLog.__table__)
    paper_preset_versions_table = cast(Table, PaperPresetVersion.__table__)

    # ``*_table.indexes`` 是各自 ``__table__`` 上的共享可变集合——跨整个测试进程只有这一份，
    # tests/unit 和 tests/integration 用的是同一个对象。摘掉索引建表之后**必须原样放回去**，
    # 否则残留的"少一个索引"状态会在同一次 pytest 运行里污染后面才跑到的
    # tests/integration/test_migration.py::test_autogenerate_produces_no_diff——它拿
    # Base.metadata 和真实 Postgres 的 schema 比对，会把这次摘除误判成一次真实的 schema 漂移。
    # 这个坑是实测出来的：整仓一起跑 `pytest` 时会复现，分开跑两个目录不会。
    removed_indexes = (
        _discard_sqlite_incompatible_indexes(tenants_table)
        + _discard_sqlite_incompatible_indexes(question_assets_table)
        + _discard_sqlite_incompatible_indexes(model_profiles_table)
        # 10 阶段 Task 1B：documents 的部分唯一索引（迁移 0007）降级到 SQLite 后会变成
        # 无条件的唯一约束，先摘掉——见 _SQLITE_INCOMPATIBLE_INDEXES 的 docstring。
        + _discard_sqlite_incompatible_indexes(documents_table)
        + _discard_sqlite_incompatible_indexes(invitations_table)
    )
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
                    question_regions_table,
                    students_table,
                    submissions_table,
                    submission_answers_table,
                    model_profiles_table,
                    usage_records_table,
                    tenant_quotas_table,
                    tenant_settings_table,
                    document_jobs_table,
                    extraction_runs_table,
                    tags_table,
                    question_tags_table,
                    answer_imports_table,
                    question_extraction_variants_table,
                    question_tag_suggestions_table,
                    question_materials_table,
                    document_images_table,
                    material_assets_table,
                    question_merge_groups_table,
                    question_folders_table,
                    tag_catalog_table,
                    paper_folders_table,
                    papers_table,
                    variation_runs_table,
                    variation_candidates_table,
                    paper_items_table,
                    paper_templates_table,
                    assignments_table,
                    teaching_classes_table,
                    class_teachers_table,
                    class_students_table,
                    assignment_classes_table,
                    assignment_items_table,
                    submission_scores_table,
                    grading_runs_table,
                    mistake_book_table,
                    practice_sessions_table,
                    comment_templates_table,
                    invitations_table,
                    audit_logs_table,
                    paper_preset_versions_table,
                ],
            )
        yield engine
    finally:
        await engine.dispose()
        _restore_sqlite_incompatible_indexes(removed_indexes)


@pytest_asyncio.fixture(loop_scope="session")
async def session_factory(db_engine: AsyncEngine) -> async_sessionmaker[AsyncSession]:
    return async_sessionmaker(bind=db_engine, expire_on_commit=False)


@pytest_asyncio.fixture(loop_scope="session")
async def patch_session_scope(
    monkeypatch: pytest.MonkeyPatch, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    """把 ``jianti_adapters.db.session.session_factory()`` 重定向到这批测试自己的内存
    SQLite ``session_factory``——供 08 阶段新增的、在 FastAPI 依赖注入之外**直接调用**
    ``session_scope()`` 的代码路径使用。

    ``client`` 夹具只覆盖了 ``jianti_api.deps.get_session``（FastAPI 依赖）；但
    ``jianti_api.routers.documents.stream_document_events``/``get_document_progress``
    与 ``jianti_api.routers.queue.stream_queue_events`` 的 SSE 生成器按 brief 明确要求
    "不持有请求级 session，生成器内部每次读快照都开一个短 session_scope()"，这些调用
    完全绕开了 ``get_session()`` 依赖，因此不会被 ``client`` 夹具的
    ``dependency_overrides`` 覆盖——不打这个补丁，它们会尝试连接
    ``jianti_core.config.settings.database_url`` 指向的真实 PostgreSQL。

    只有显式请求这个夹具的测试才会生效（不是 ``autouse``），避免悄悄改变其它测试模块里
    ``session_scope()`` 的行为——``monkeypatch`` 本身在测试结束时自动还原。
    """
    import jianti_adapters.db.session as session_module

    monkeypatch.setattr(session_module, "session_factory", lambda: session_factory)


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


SEEDED_TEACHER_CASDOOR_ID = "u-teacher-demo"


async def seeded_uploader_id(session: AsyncSession) -> UUID | None:
    """直接写库造原卷的夹具用：上传者 = ``seeded_teacher``。

    终审 C1 起原卷只对上传者本人可见（``jianti_api.document_access``）——``created_by`` 为空的文档谁也打不开，
    以 ``seeded_teacher`` 身份测文档端点的夹具要把它记成上传者（夹具还没建这位老师时返回 ``None``）。
    """
    return (
        await session.execute(select(User.id).where(User.casdoor_id == SEEDED_TEACHER_CASDOOR_ID))
    ).scalar_one_or_none()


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
            casdoor_id=SEEDED_TEACHER_CASDOOR_ID,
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


@pytest_asyncio.fixture(loop_scope="session")
async def seeded_school_admin(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> User:
    """``seeded_teacher.home_tenant`` 里的一位校管——07 起的测试需要区分「校管 vs 教师」

    （``MODEL_KEY_CONFIGURE``/``USAGE_VIEW`` 两个 Action 校管是 ``●`` 而教师是 ``◐``），
    现有的 ``seeded_teacher`` 只提供教师角色，测不出这条区分。
    """
    async with session_factory() as session:
        admin = User(
            casdoor_id="u-school-admin-demo",
            email="admin@example.com",
            display_name="示例校管",
            pool=UserPool.BIZ,
            status=UserStatus.ACTIVE,
        )
        session.add(admin)
        await session.flush()
        session.add(
            TenantMember(
                tenant_id=seeded_teacher.home_tenant.id,
                user_id=admin.id,
                role=MembershipRole.SCHOOL_ADMIN,
                status=MembershipStatus.ACTIVE,
            )
        )
        await session.commit()
        return admin


@pytest_asyncio.fixture(loop_scope="session")
async def seeded_second_teacher(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> User:
    """``seeded_teacher.home_tenant`` 里的另一位教师——测「校管不能动别人的 personal 行」

    「教师看不到同校其他教师的 personal 配置」这两条规则，都需要**同一租户内**至少两个
    教师身份；``seeded_teacher`` 单独提供不了第二个身份。
    """
    async with session_factory() as session:
        teacher = User(
            casdoor_id="u-teacher-second-demo",
            email="teacher2@example.com",
            display_name="示例教师二",
            pool=UserPool.BIZ,
            status=UserStatus.ACTIVE,
        )
        session.add(teacher)
        await session.flush()
        session.add(
            TenantMember(
                tenant_id=seeded_teacher.home_tenant.id,
                user_id=teacher.id,
                role=MembershipRole.TEACHER,
                status=MembershipStatus.ACTIVE,
            )
        )
        await session.commit()
        return teacher


class SeededStudent(NamedTuple):
    user: User
    student: Student
    #: 这名学生的 Bearer token（``mint_token(sub=user.casdoor_id)``），调学生端端点直接用。
    token: str


async def _seed_student(
    session_factory: async_sessionmaker[AsyncSession],
    tenant: Tenant,
    *,
    casdoor_id: str,
    email: str,
    display_name: str,
    student_no: str,
    name: str,
    mint_token: MintTokenFn,
) -> SeededStudent:
    async with session_factory() as session:
        user = User(
            casdoor_id=casdoor_id,
            email=email,
            display_name=display_name,
            pool=UserPool.BIZ,
            status=UserStatus.ACTIVE,
        )
        session.add(user)
        await session.flush()
        session.add(
            TenantMember(
                tenant_id=tenant.id,
                user_id=user.id,
                role=MembershipRole.STUDENT,
                status=MembershipStatus.ACTIVE,
            )
        )
        student = Student(tenant_id=tenant.id, student_no=student_no, name=name, user_id=user.id)
        session.add(student)
        await session.commit()
        return SeededStudent(user=user, student=student, token=mint_token(sub=casdoor_id))


@pytest_asyncio.fixture(loop_scope="session")
async def seeded_student(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher, mint_token: MintTokenFn
) -> SeededStudent:
    """``seeded_teacher.home_tenant`` 里的一名学生：``role=student`` 的成员 + 已关联账号的 ``students`` 行
    （docs/plan/13 R17：学生端一切查询都经 ``students.user_id`` 解析「当前学生」）。
    """
    return await _seed_student(
        session_factory,
        seeded_teacher.home_tenant,
        casdoor_id="u-student-demo",
        email="student@example.com",
        display_name="示例学生",
        student_no="S0001",
        name="演示学生",
        mint_token=mint_token,
    )


@pytest_asyncio.fixture(loop_scope="session")
async def seeded_second_student(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher, mint_token: MintTokenFn
) -> SeededStudent:
    """同一租户的另一名已关联账号的学生——越权测试用（拿别人的提交 id 调学生端端点应当 404）。

    **不在** ``seeded_class`` 里：布置给 ``seeded_class`` 只会给 ``seeded_student`` 建提交，数量断言保持简单；
    要测「同班两个学生互不可见」时由测试自己把他加进班。
    """
    return await _seed_student(
        session_factory,
        seeded_teacher.home_tenant,
        casdoor_id="u-student-second-demo",
        email="student2@example.com",
        display_name="示例学生二",
        student_no="S0002",
        name="演示学生二",
        mint_token=mint_token,
    )


@pytest_asyncio.fixture(loop_scope="session")
async def seeded_class(
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
) -> TeachingClass:
    """``seeded_teacher`` 任教（``class_teachers.role = lead``）的一个班，班里只有 ``seeded_student``。"""
    async with session_factory() as session:
        klass = TeachingClass(
            tenant_id=seeded_teacher.home_tenant.id,
            name="七年级一班",
            grade="七年级",
            subject="数学",
            school_year="2026",
        )
        session.add(klass)
        await session.flush()
        session.add(
            ClassTeacher(
                tenant_id=seeded_teacher.home_tenant.id,
                class_id=klass.id,
                user_id=seeded_teacher.user.id,
                role=ClassTeacherRole.LEAD,
            )
        )
        session.add(
            ClassStudent(
                tenant_id=seeded_teacher.home_tenant.id,
                class_id=klass.id,
                student_id=seeded_student.student.id,
                seat_number="1",
            )
        )
        await session.commit()
        return klass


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

    home 原卷的上传者是 ``seeded_teacher``（docs/plan/14 A5：题目的有效创建者 =
    ``COALESCE(questions.created_by, documents.created_by)``，私人题只有有效创建者看得见——
    不写上传者，这三道题对谁都不可见）。
    """
    async with session_factory() as session:
        document = Document(
            tenant_id=seeded_teacher.home_tenant.id,
            name="示例试卷",
            mime_type="application/pdf",
            page_count=1,
            created_by=seeded_teacher.user.id,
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
