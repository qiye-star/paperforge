"""ingestion：原卷、页面、识题任务。移植自 db/schema.ts 的 documents / pages /
extraction_runs / document_jobs / answer_imports，字段语义不变（docs/rebuild/04 §2.2）。

document_sections 是新表（决策 18：题号按节唯一，不再要求全卷连续）。
"""

from __future__ import annotations

from datetime import datetime
from typing import Any
from uuid import UUID

from sqlalchemy import CheckConstraint, ForeignKey, Index, UniqueConstraint, text
from sqlalchemy.engine.default import DefaultExecutionContext
from sqlalchemy.orm import Mapped, mapped_column

from jianti_adapters.db.base import Base
from jianti_adapters.db.enums import (
    AnswerImportStatus,
    ContentKind,
    DocumentJobStatus,
    DocumentStatus,
    ExtractionRunStatus,
    LooseImageReason,
    LooseImageStatus,
)
from jianti_adapters.db.mixins import CreatedByMixin, TenantScoped, TimestampMixin, UUIDPrimaryKey
from jianti_adapters.db.types import enum_col
from jianti_core.time import now
from jianti_domains.ingestion.document_dedup import document_name_key


def _name_key_from_name(context: DefaultExecutionContext) -> str:
    """``documents.name_key`` 的 INSERT 默认值：由同一行的 ``name`` 算出
    （``document_dedup.document_name_key``）。

    放在列默认值里而不是每个建文档的地方各算一次：``POST /documents``、测试种子、以后 11 阶段的合成文档
    都经过这里，
    名字和键不会有一处忘了同步。显式传了 ``name_key`` 的插入不走这里。
    """
    # SQLAlchemy 没给 ``get_current_parameters`` 标类型（2.0 仍是 untyped）。
    params: dict[str, Any] = context.get_current_parameters()  # type: ignore[no-untyped-call]
    return document_name_key(str(params["name"]))


class Document(UUIDPrimaryKey, TenantScoped, CreatedByMixin, TimestampMixin, Base):
    """原卷。docs/rebuild/11 §4.3：变式题也挂在一个合成 Document 下

    （``page_count=0``, ``status='complete'``），这样变式题目复用同一套题目模型，
    不需要为「无原卷的题目」开特例——``page_count=0`` 时 review_ready 的页码判定
    天然为假，但变式题走的是直接 approved 写入，不经过审核流程，不受影响。
    """

    __tablename__ = "documents"

    name: Mapped[str]
    mime_type: Mapped[str]
    original_key: Mapped[str | None]
    status: Mapped[DocumentStatus] = mapped_column(
        enum_col(DocumentStatus, "documents_status"), default=DocumentStatus.UPLOADING
    )
    content_kind: Mapped[ContentKind | None] = mapped_column(enum_col(ContentKind, "documents_content_kind"))
    page_count: Mapped[int] = mapped_column(default=0)
    subject: Mapped[str | None]
    grade: Mapped[str | None]
    source_year: Mapped[int | None]
    source_exam_type: Mapped[str | None]
    source_region: Mapped[str | None]
    source_textbook: Mapped[str | None]
    source_school: Mapped[str | None]
    checksum: Mapped[str | None]
    error: Mapped[str | None]
    source_removed_at: Mapped[datetime | None]
    #: 路径 A 对整份文档的完整解析结果（序列化后的 ParseResult：sections + questions +
    #: images），随「开始识别」一起提交（docs/rebuild/08b §3.3）——不是 worker 补的。
    #: 为 NULL 时管道恒走 vision_single，行为与 08 阶段现状完全一致，这是 08b「回退
    #: 方案」的字面实现：停止在前端填充这个字段即可整体退回纯视觉，不需要改任何代码。
    text_parse_result: Mapped[dict[str, Any] | None]
    #: 10f 同名拦截（决策 40）：``document_dedup.document_name_key(name)``。文档没有改名接口，只在插入时写。
    name_key: Mapped[str] = mapped_column(default=_name_key_from_name)
    #: 10f 整卷内容查重（决策 41）：第一次入队时按页码顺序算好的逐页文字指纹
    #: （``document_dedup.page_fingerprint``，
    #: 没有可比文字的页为 ``null``）；为空表示还没入过队（或是 10f 之前的文档、还没补算）。
    page_fingerprints: Mapped[list[Any] | None]

    __table_args__ = (
        Index("ix_documents_tenant_id_created_at", "tenant_id", "created_at"),
        # 迁移 0012：同名查询 ``tenant_id + name_key``。**不唯一**——教师点「仍然上传」后同名文档可以并存。
        Index("ix_documents_tenant_id_name_key", "tenant_id", "name_key"),
        # 迁移 0007：``POST /documents`` 的去重查询谓词就是 ``tenant_id + checksum``
        # （``jianti_domains.ingestion.document_dedup``），没有这条索引就是一次全表扫描。
        # **部分唯一**（``WHERE status <> 'failed'``）——查询侧的谓词有三个条件，唯一性
        # 只覆盖前两个，因为 ``failed`` 的行必须允许同 checksum 再建一行（重传）。这条
        # 索引同时是并发 ``POST /documents`` 竞态的结构性修复：数据库自己做原子的
        # "检查并占坑"，见迁移 0007 的 docstring。
        # 迁移 0022（终审 C1）：原卷归上传者所有，唯一性收窄到 ``tenant_id + created_by + checksum``——
        # 同校两位老师各传一次同一份 PDF 时各得一份自己的文档。``created_by`` 为空（上传者账号已删，外键
        # SET NULL）的行按 PostgreSQL 默认的 NULL 互不相等不参与唯一性——这类行没人能再打开，也不会再被
        # 去重命中。
        # 索引名沿用旧名（``docs/plan/10`` 与 SQLite 测试替身按名登记）。
        Index(
            "ix_documents_tenant_id_checksum",
            "tenant_id",
            "created_by",
            "checksum",
            unique=True,
            postgresql_where=text("status <> 'failed'"),
        ),
    )


class DocumentSection(UUIDPrimaryKey, TenantScoped, TimestampMixin, Base):
    """一份原卷内的学科/板块分节（决策 18，docs/rebuild/01 §2.2b：学科归属在节上，不在文档上）。

    题号在节内唯一（见 bank.py 的 Question.__table_args__），不再要求全卷 1..N 连续——
    真实题库分科重排是常态（2020 答案实测 1..24,26 → 重排 1..24 → 重排 1..11）。
    """

    __tablename__ = "document_sections"

    document_id: Mapped[UUID] = mapped_column(ForeignKey("documents.id", ondelete="CASCADE"))
    ordinal: Mapped[int]
    label: Mapped[str]
    subject: Mapped[str | None]
    #: docs/rebuild/10d §四（决策 30）：标签分类调用判出的学科与路径 A 的候选不一致——审核台在节标题上
    #: 显示「学科待确认」，教师改过学科（``PATCH /documents/{id}/sections/{sid}``）即清掉。
    subject_needs_review: Mapped[bool] = mapped_column(default=False)
    is_question_section: Mapped[bool] = mapped_column(default=True)
    page_from: Mapped[int | None]
    page_to: Mapped[int | None]

    __table_args__ = (UniqueConstraint("document_id", "ordinal"),)


class Page(UUIDPrimaryKey, TenantScoped, Base):
    """原卷渲染出的页面图。旧表无 updated_at——页面一旦渲染完成即不可变，只会被删除重建。"""

    __tablename__ = "pages"

    document_id: Mapped[UUID] = mapped_column(ForeignKey("documents.id", ondelete="CASCADE"))
    page_number: Mapped[int]
    storage_key: Mapped[str]
    width: Mapped[int]
    height: Mapped[int]
    status: Mapped[str] = mapped_column(default="ready")
    checksum: Mapped[str | None]
    #: 浏览器渲染时 pdf.js getTextContent() 的结果——双路解析路径 A 的输入
    #: （docs/rebuild/08b）。上传时由前端一并写入，不是 worker 补的。
    text_layer: Mapped[dict[str, Any] | None]
    #: 路径 A 在这一页做的图片选项几何归组假设（docs/rebuild/08b §4.4）——与
    #: text_layer 同源、同时机写入，但语义不同（一个是文字层原始结果，一个是对图片的
    #: 几何分组假设），故意分成两列而不是合并进 text_layer 的 JSON 形状。
    image_hypotheses: Mapped[dict[str, Any] | None]
    created_at: Mapped[datetime] = mapped_column(default=now)

    __table_args__ = (UniqueConstraint("document_id", "page_number"),)


class DocumentImage(UUIDPrimaryKey, TenantScoped, TimestampMixin, Base):
    """待绑定图片（docs/rebuild/10e §2.1，决策 31~33）：路径 A 判成「空档」、不自动归属任何一题的图。

    ``(document_id, page_number, image_key)`` 是跨多次识别的稳定键——``image_key`` 是路径 A 的
    ``imageId``（pdf.js 页内对象 id，**不是**存储 key）。``status`` 为 ``bound``/``ignored`` 是教师的决定，
    重新识别不重置（``SqlExtractionRepository.replace_loose_images``）。``candidates`` 是落库时解析好的
    ``[{questionId, relation, suggested}]``。``bound_asset_id`` 指向绑定时建出的那张图——
    ``question_assets`` 或 ``material_assets`` 之一（看 ``bound_question_id``/``bound_material_id`` 哪个
    非空），所以没有外键。
    """

    __tablename__ = "document_images"

    document_id: Mapped[UUID] = mapped_column(ForeignKey("documents.id", ondelete="CASCADE"))
    page_id: Mapped[UUID | None] = mapped_column(ForeignKey("pages.id", ondelete="SET NULL"))
    page_number: Mapped[int]
    image_key: Mapped[str]
    bbox: Mapped[dict[str, Any]]
    native_width: Mapped[int | None]
    native_height: Mapped[int | None]
    reason: Mapped[LooseImageReason] = mapped_column(
        enum_col(LooseImageReason, "document_images_reason", length=16)
    )
    candidates: Mapped[list[Any]] = mapped_column(default=list)
    status: Mapped[LooseImageStatus] = mapped_column(
        enum_col(LooseImageStatus, "document_images_status", length=16), default=LooseImageStatus.PENDING
    )
    bound_question_id: Mapped[UUID | None] = mapped_column(ForeignKey("questions.id", ondelete="SET NULL"))
    bound_material_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("question_materials.id", ondelete="SET NULL")
    )
    bound_asset_id: Mapped[UUID | None]
    decided_by: Mapped[UUID | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    decided_at: Mapped[datetime | None]

    __table_args__ = (
        UniqueConstraint("document_id", "page_number", "image_key"),
        Index("ix_document_images_bound_question_id", "bound_question_id"),
        Index("ix_document_images_bound_material_id", "bound_material_id"),
    )


class ExtractionRun(UUIDPrimaryKey, TenantScoped, Base):
    """单页一次识题尝试。旧表无 updated_at——状态变化即产生新行为（重试会覆盖同一行,

    见 idempotency_key 唯一索引），不需要单独的更新时间戳。
    """

    __tablename__ = "extraction_runs"

    document_id: Mapped[UUID] = mapped_column(ForeignKey("documents.id", ondelete="CASCADE"))
    page_id: Mapped[UUID | None] = mapped_column(ForeignKey("pages.id", ondelete="SET NULL"))
    page_number: Mapped[int | None]
    model_profile_id: Mapped[UUID | None]
    provider: Mapped[str]
    model: Mapped[str]
    status: Mapped[ExtractionRunStatus] = mapped_column(
        enum_col(ExtractionRunStatus, "extraction_runs_status")
    )
    attempt: Mapped[int] = mapped_column(default=1)
    idempotency_key: Mapped[str | None] = mapped_column(unique=True)
    raw_json: Mapped[dict[str, Any] | None]
    error: Mapped[str | None]
    error_code: Mapped[str | None]
    next_attempt_at: Mapped[datetime | None]
    lease_owner: Mapped[str | None]
    lease_expires_at: Mapped[datetime | None]
    created_at: Mapped[datetime] = mapped_column(default=now)
    finished_at: Mapped[datetime | None]

    __table_args__ = (
        Index("ix_extraction_runs_document_id_created_at", "document_id", "created_at"),
        Index("ix_extraction_runs_status_next_attempt_at", "status", "next_attempt_at"),
        # 迁移 0005：running 时租约字段绝不为 NULL——把上面 docstring 描述的应用层双重
        # 防御结构性地钉进数据库（docs/rebuild/08 T9）。
        CheckConstraint(
            "status <> 'running' OR (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)",
            name="running_has_lease",
        ),
        # 派发/租约回收 SQL 的索引支撑：running 行只占全表极小一部分，部分索引足够小。
        Index(
            "ix_extraction_runs_active_leases",
            "lease_expires_at",
            postgresql_where=text("status = 'running'"),
        ),
    )


class DocumentJob(TenantScoped, Base):
    """一份文档的识题任务，document_id 本身就是主键——一份文档同一时刻只有一个任务。

    lib/job-lease.ts 的租约字段原样保留：status='processing' 时 lease_expires_at
    绝不应为 NULL（旧实现靠 ``IS NOT NULL AND lease_expires_at >= ?`` 两次防御；
    这里用 CHECK 结构性排除掉那个需要防御的状态，见 Alembic 迁移里的约束）。
    """

    __tablename__ = "document_jobs"

    document_id: Mapped[UUID] = mapped_column(
        ForeignKey("documents.id", ondelete="CASCADE"), primary_key=True
    )
    profile_id: Mapped[UUID | None]
    status: Mapped[DocumentJobStatus] = mapped_column(
        enum_col(DocumentJobStatus, "document_jobs_status"), default=DocumentJobStatus.QUEUED
    )
    priority: Mapped[int] = mapped_column(default=0)
    attempt: Mapped[int] = mapped_column(default=0)
    next_attempt_at: Mapped[datetime | None]
    lease_owner: Mapped[str | None]
    lease_expires_at: Mapped[datetime | None]
    last_error: Mapped[str | None]
    question_total: Mapped[int | None]
    completed_question_numbers: Mapped[list[Any]] = mapped_column(default=list)
    stream_phase: Mapped[str] = mapped_column(default="queued")
    last_stream_event_at: Mapped[datetime | None]
    stream_message: Mapped[str | None]
    queued_at: Mapped[datetime] = mapped_column(default=now)
    started_at: Mapped[datetime | None]
    finished_at: Mapped[datetime | None]
    updated_at: Mapped[datetime] = mapped_column(default=now, onupdate=now)

    __table_args__ = (
        Index("ix_document_jobs_status_next_attempt_at_queued_at", "status", "next_attempt_at", "queued_at"),
        Index("ix_document_jobs_tenant_id_status", "tenant_id", "status"),
        # 迁移 0005：这两条 CHECK 就是上面 docstring 说的"这里用 CHECK 结构性排除掉那个
        # 需要防御的状态"（docs/rebuild/08 T9）。
        CheckConstraint(
            "status <> 'processing' OR (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)",
            name="processing_has_lease",
        ),
        CheckConstraint(
            "status <> 'retry_wait' OR next_attempt_at IS NOT NULL",
            name="retry_wait_has_next_attempt",
        ),
        # 三条非唯一部分索引，给 09 起的派发/租约回收 SQL 用——排队中/处理中/待重试的行
        # 各自只占全表极小一部分。
        Index(
            "ix_document_jobs_dispatch",
            "tenant_id",
            text("priority DESC"),
            "queued_at",
            postgresql_where=text("status = 'queued'"),
        ),
        Index(
            "ix_document_jobs_active_leases",
            "tenant_id",
            "lease_expires_at",
            postgresql_where=text("status = 'processing'"),
        ),
        Index(
            "ix_document_jobs_due_retry",
            "next_attempt_at",
            postgresql_where=text("status = 'retry_wait'"),
        ),
    )


class AnswerImport(UUIDPrimaryKey, TenantScoped, TimestampMixin, Base):
    """独立答案卷导入（与原卷分开上传时用）。新增 lease_owner/lease_expires_at——

    旧实现卡在 processing 的行只能靠 db/bootstrap.ts 崩溃修复 #13 兜底标 failed；
    加上租约字段后 08 阶段可以像 document_jobs 一样正常回收，而不是无脑标失败。
    """

    __tablename__ = "answer_imports"

    document_id: Mapped[UUID] = mapped_column(ForeignKey("documents.id", ondelete="CASCADE"))
    #: 答案卷作为它自己独立的 ``Document`` 上传（同任何其他文档的完整流程，这样它才有真正的
    #: 存储 key 与 ``pages`` 行——裁剪 role=answer 的图的前提，见 docs/rebuild/10 §1.2），
    #: 这一列把它关联回本批导入。``document_id`` 指向被填充答案的原卷，语义不同，故分开两列。
    #: ``SET NULL`` 而不是 ``CASCADE``：删掉那份"答案卷文档"不该连带删掉这次导入的记录。
    source_document_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("documents.id", ondelete="SET NULL")
    )
    source_name: Mapped[str]
    status: Mapped[AnswerImportStatus] = mapped_column(
        enum_col(AnswerImportStatus, "answer_imports_status"), default=AnswerImportStatus.PROCESSING
    )
    result_json: Mapped[dict[str, Any] | None]
    error: Mapped[str | None]
    lease_owner: Mapped[str | None]
    lease_expires_at: Mapped[datetime | None]

    __table_args__ = (
        Index("ix_answer_imports_document_id_created_at", "document_id", "created_at"),
        # 迁移 0007：按 source_document_id 反查"这份答案卷文档参与了哪些导入"。
        Index("ix_answer_imports_source_document_id", "source_document_id"),
    )
