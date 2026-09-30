"""bank：题目、标签、文件夹、变式生成工作流。移植自 db/schema.ts 的 questions /
question_folders / question_regions / question_assets / tags / question_tags /
tag_catalog / variation_runs / variation_candidates（docs/rebuild/04 §2.3）。

question_extraction_variants 是新表（docs/rebuild/08b：双路解析各自的原始结果，
供审核页并排展示差异）。
"""

from __future__ import annotations

from datetime import datetime
from typing import Any
from uuid import UUID

from sqlalchemy import ForeignKey, Index, String, UniqueConstraint, text
from sqlalchemy.orm import Mapped, mapped_column

from jianti_adapters.db.base import Base
from jianti_adapters.db.enums import (
    AnswerSource,
    AnswerStatus,
    AssetKind,
    AssetRole,
    AssetSource,
    ExtractionAgreement,
    ExtractionVariantSource,
    MaterialOrigin,
    QuestionStatus,
    QuestionType,
    QuestionVisibility,
    RegionPart,
    RegionSource,
    TagSource,
    VariationCandidateStatus,
    VariationDiagramMode,
    VariationQualityMode,
    VariationRunStatus,
)
from jianti_adapters.db.mixins import CreatedByMixin, TenantScoped, TimestampMixin, UUIDPrimaryKey
from jianti_adapters.db.types import ORDERED_JSON, SCORE, enum_col
from jianti_core.time import now


class QuestionFolder(UUIDPrimaryKey, TenantScoped, TimestampMixin, Base):
    __tablename__ = "question_folders"

    parent_id: Mapped[UUID | None] = mapped_column(ForeignKey("question_folders.id", ondelete="RESTRICT"))
    name: Mapped[str]

    __table_args__ = (Index("ix_question_folders_tenant_id_parent_id", "tenant_id", "parent_id"),)


class Question(UUIDPrimaryKey, TenantScoped, CreatedByMixin, TimestampMixin, Base):
    """题目。``section_id`` NOT NULL——唯一索引是 (document_id, section_id, number)，

    PostgreSQL 视 NULL 互不相等，可空的 section_id 等于静默关掉这条约束（决策 18）。
    ``needs_human_review`` 保持可空（三态：NULL=未知，按需复核）——见
    Alembic 迁移 0002 的不变量 1 触发器，``COALESCE(NEW.needs_human_review, TRUE)``
    只有在可空时才有意义。``options`` 用 ORDERED_JSON 而非默认 JSONB——R3
    （docs/rebuild/11 变式内容哈希）要求逐字节保留 [{key,content}] 的原始顺序，
    JSONB 会重排对象内部键序。
    """

    __tablename__ = "questions"

    document_id: Mapped[UUID] = mapped_column(ForeignKey("documents.id", ondelete="CASCADE"))
    section_id: Mapped[UUID] = mapped_column(ForeignKey("document_sections.id", ondelete="RESTRICT"))
    number: Mapped[str]
    type: Mapped[QuestionType] = mapped_column(enum_col(QuestionType, "questions_type"))
    stem: Mapped[str]
    options: Mapped[list[Any] | None] = mapped_column(ORDERED_JSON)
    answer: Mapped[str] = mapped_column(default="")
    analysis: Mapped[str] = mapped_column(default="")
    answer_status: Mapped[AnswerStatus] = mapped_column(
        enum_col(AnswerStatus, "questions_answer_status"), default=AnswerStatus.PRESENT
    )
    page_number: Mapped[int]
    bbox: Mapped[dict[str, Any]]
    status: Mapped[QuestionStatus] = mapped_column(
        enum_col(QuestionStatus, "questions_status"), default=QuestionStatus.PENDING
    )
    needs_human_review: Mapped[bool | None]
    confidence: Mapped[float] = mapped_column(default=0.0)
    score: Mapped[Any] = mapped_column(SCORE, default=0)
    visibility: Mapped[QuestionVisibility] = mapped_column(
        enum_col(QuestionVisibility, "questions_visibility"), default=QuestionVisibility.PRIVATE
    )
    folder_id: Mapped[UUID | None] = mapped_column(ForeignKey("question_folders.id", ondelete="SET NULL"))
    parent_question_id: Mapped[UUID | None] = mapped_column(ForeignKey("questions.id", ondelete="SET NULL"))
    parent_external_id: Mapped[str | None]
    variation_kind: Mapped[str | None]
    variation_review_status: Mapped[str | None]
    variation_review: Mapped[dict[str, Any] | None]
    #: docs/rebuild/10d §三（决策 26）：共用的阅读材料。小题仍是普通题目，这里只挂一个指针；
    #: 材料被删（教师「拆开」）时回到 NULL，小题本身不受影响。
    material_id: Mapped[UUID | None] = mapped_column(ForeignKey("question_materials.id", ondelete="SET NULL"))
    #: 在材料内的顺序（0 起），``material_id`` 为空时也为空。
    material_order: Mapped[int | None]
    #: docs/rebuild/10f §4.2（决策 42）：**进入题库时**按当时内容算好的题目指纹
    #: （``jianti_domains.bank.question_groups.question_fingerprint``），之后改题不重算——它记的是
    #: 「原卷上这道题长什么样」，同一份卷以后再导入仍能认回这一组。为空：还没进过题库，或不参与合并
    #: （题干太短、同文档撞指纹）。
    fingerprint: Mapped[str | None] = mapped_column(String(64))
    #: 教师点过「不是同一道题 / 拆开」：以后不再自动合并。
    merge_opt_out: Mapped[bool] = mapped_column(default=False)
    #: 所在的合并组（同一道题的几份）；不在组里为空。组被解散时回到空。``use_alter``：与
    #: ``question_merge_groups.main_question_id`` 互相引用，建表时这条外键要晚一步加。
    merge_group_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("question_merge_groups.id", ondelete="SET NULL", use_alter=True)
    )
    #: 阶段 14 R6：平台公共题库的题是从哪道校本题采纳来的（反查 + 防重复采纳，部分唯一索引）。
    adopted_from_id: Mapped[UUID | None] = mapped_column(ForeignKey("questions.id", ondelete="SET NULL"))

    __table_args__ = (
        UniqueConstraint("document_id", "section_id", "number"),
        Index("ix_questions_document_id_page_number", "document_id", "page_number"),
        Index("ix_questions_type_status", "type", "status"),
        Index("ix_questions_folder_id_updated_at", "folder_id", "updated_at"),
        Index("ix_questions_parent_question_id", "parent_question_id"),
        Index("ix_questions_tenant_id_visibility", "tenant_id", "visibility"),
        Index("ix_questions_material_id", "material_id"),
        Index("ix_questions_tenant_id_fingerprint", "tenant_id", "fingerprint"),
        Index("ix_questions_merge_group_id", "merge_group_id"),
        Index(
            "uq_questions_adopted_from_id",
            "adopted_from_id",
            unique=True,
            postgresql_where=text("adopted_from_id IS NOT NULL"),
        ),
    )


class QuestionMergeGroup(UUIDPrimaryKey, TenantScoped, TimestampMixin, Base):
    """同一道题的几份（docs/rebuild/10f §4.2，决策 42）：题库里只显示主版本一张卡，卡上列出全部来源。

    成员是普通题目（``questions.merge_group_id`` 指过来），每份文档至多一道。``owner_id`` 是这几份题所在文档的
    上传者——只在同一位老师自己的题里合并。``main_question_id`` 对 ``questions`` 是 **RESTRICT**：主版本所在的
    文档被删之前，应用必须先换好主版本（``jianti_adapters.bank.question_groups.leave_group``），数据库兜底。
    """

    __tablename__ = "question_merge_groups"

    owner_id: Mapped[UUID] = mapped_column(ForeignKey("users.id", ondelete="RESTRICT"))
    fingerprint: Mapped[str] = mapped_column(String(64))
    main_question_id: Mapped[UUID] = mapped_column(ForeignKey("questions.id", ondelete="RESTRICT"))
    #: 教师点过「设为主版本」：之后新来的一份即使有答案也不自动换。
    main_pinned: Mapped[bool] = mapped_column(default=False)

    __table_args__ = (
        UniqueConstraint("tenant_id", "owner_id", "fingerprint"),
        Index("ix_question_merge_groups_main_question_id", "main_question_id"),
    )


class QuestionMaterial(UUIDPrimaryKey, TenantScoped, TimestampMixin, Base):
    """共用材料（阅读材料 + 多个小题，docs/rebuild/10d §三，决策 26）。

    不做父子题：``questions.parent_question_id`` 已经是变式的语义（「变式不能套娃」），小题的题号
    完整性、逐题给分与批改都按「一题一行」设计，所以材料是一张独立的表，小题用 ``material_id``
    指过来。``regions`` 是材料在原卷上的框（与 ``question_regions`` 同一坐标系），直接存 JSON——
    材料不参与裁剪题图，不需要一张独立的分段表。
    """

    __tablename__ = "question_materials"

    document_id: Mapped[UUID] = mapped_column(ForeignKey("documents.id", ondelete="CASCADE"))
    section_id: Mapped[UUID] = mapped_column(ForeignKey("document_sections.id", ondelete="CASCADE"))
    ordinal: Mapped[int] = mapped_column(default=0)
    content: Mapped[str] = mapped_column(default="")
    page_number: Mapped[int]
    regions: Mapped[list[Any]]
    origin: Mapped[MaterialOrigin] = mapped_column(
        enum_col(MaterialOrigin, "question_materials_origin", length=16), default=MaterialOrigin.MANUAL
    )

    __table_args__ = (Index("ix_question_materials_document_id", "document_id"),)


class MaterialAsset(UUIDPrimaryKey, TenantScoped, Base):
    """共用材料的图（docs/rebuild/10e §2.1，决策 34）：图片挂在材料上，组卷时随材料组印一次，
    **不复制到每道小题**。目前只由「待绑定图片 → 绑成材料的图」产生（从页图按 ``bbox`` 裁剪），
    ``storage_key`` 进对象回收的引用集（``admin/gc_objects.py``）。"""

    __tablename__ = "material_assets"

    material_id: Mapped[UUID] = mapped_column(ForeignKey("question_materials.id", ondelete="CASCADE"))
    page_id: Mapped[UUID | None] = mapped_column(ForeignKey("pages.id", ondelete="SET NULL"))
    page_number: Mapped[int]
    bbox: Mapped[dict[str, Any]]
    storage_key: Mapped[str]
    source: Mapped[AssetSource] = mapped_column(
        enum_col(AssetSource, "material_assets_source"), default=AssetSource.RENDERED_CROP
    )
    native_width: Mapped[int | None]
    native_height: Mapped[int | None]
    position: Mapped[int] = mapped_column(default=0)
    created_at: Mapped[datetime] = mapped_column(default=now)

    __table_args__ = (Index("ix_material_assets_material_id", "material_id"),)


class QuestionExtractionVariant(UUIDPrimaryKey, TenantScoped, TimestampMixin, Base):
    """双路解析（文字层 / 视觉模型）各自的原始结果，供审核页并排展示差异

    （docs/rebuild/08b）。``payload_json`` 用 ORDERED_JSON——同 Question.options 的理由，
    这里存的是完整题目结构，同样要保序才能和 Question.options 的哈希输入保持一致。
    """

    __tablename__ = "question_extraction_variants"

    question_id: Mapped[UUID] = mapped_column(ForeignKey("questions.id", ondelete="CASCADE"))
    source: Mapped[ExtractionVariantSource] = mapped_column(
        enum_col(ExtractionVariantSource, "question_extraction_variants_source")
    )
    payload: Mapped[dict[str, Any]] = mapped_column(ORDERED_JSON)
    agreement: Mapped[ExtractionAgreement] = mapped_column(
        enum_col(ExtractionAgreement, "question_extraction_variants_agreement")
    )
    field_diff: Mapped[list[Any] | None]
    #: 路径 A 从解析文字反推出的答案标记 inferred，权重低于路径 B 的图形标注读出值。
    #: 只在 source='text' 且该行确实补全了答案时有意义。
    answer_source: Mapped[AnswerSource | None] = mapped_column(
        enum_col(AnswerSource, "question_extraction_variants_answer_source")
    )

    __table_args__ = (UniqueConstraint("question_id", "source"),)


class QuestionRegion(UUIDPrimaryKey, TenantScoped, Base):
    """跨页题目的分段框选。"""

    __tablename__ = "question_regions"

    question_id: Mapped[UUID] = mapped_column(ForeignKey("questions.id", ondelete="CASCADE"))
    page_id: Mapped[UUID | None] = mapped_column(ForeignKey("pages.id", ondelete="SET NULL"))
    page_number: Mapped[int]
    bbox: Mapped[dict[str, Any]]
    position: Mapped[int] = mapped_column(default=0)
    #: docs/rebuild/10d §1.2（决策 29）：``auto_*`` 由识题管道生成，重新识别时可被替换；
    #: ``manual`` 由教师画或拖过，永不被覆盖。
    source: Mapped[RegionSource] = mapped_column(
        enum_col(RegionSource, "question_regions_source", length=16),
        default=RegionSource.MANUAL,
    )
    #: docs/rebuild/10e §2.1（决策 35）：题面框还是答案区。同一页上一题可以各有一段，唯一约束因此带上它。
    part: Mapped[RegionPart] = mapped_column(
        enum_col(RegionPart, "question_regions_part", length=16),
        default=RegionPart.QUESTION,
    )
    created_at: Mapped[datetime] = mapped_column(default=now)

    __table_args__ = (
        UniqueConstraint("question_id", "page_number", "part"),
        Index("ix_question_regions_page_id", "page_id"),
    )


class QuestionAsset(UUIDPrimaryKey, TenantScoped, Base):
    """题目关联的图片（题图/选项图/答案图）。决策 20：``role`` 从 question|answer

    扩展为 question|option|answer，``option_key`` 是必需的新角色——图片选项若被当成
    普通题图，"哪张图对应哪个选项"的信息就丢了，组卷时学生卷必然排版错乱。
    """

    __tablename__ = "question_assets"

    question_id: Mapped[UUID] = mapped_column(ForeignKey("questions.id", ondelete="CASCADE"))
    page_id: Mapped[UUID | None] = mapped_column(ForeignKey("pages.id", ondelete="SET NULL"))
    kind: Mapped[AssetKind] = mapped_column(enum_col(AssetKind, "question_assets_kind"))
    role: Mapped[AssetRole] = mapped_column(
        enum_col(AssetRole, "question_assets_role"), default=AssetRole.QUESTION
    )
    #: 'A'/'B'/… ——非选项图为 NULL。docs/rebuild/12：学生卷渲染 role='option' 的图时
    #: 必须按这个键排到对应选项位置。
    option_key: Mapped[str | None] = mapped_column(index=False)
    label: Mapped[str] = mapped_column(default="题图")
    source_key: Mapped[str | None]
    crop_key: Mapped[str | None]
    #: pdf_xobject（从 PDF 直接提取，决策 19）或 rendered_crop（矢量图回退）。
    source: Mapped[AssetSource | None] = mapped_column(enum_col(AssetSource, "question_assets_source"))
    native_width: Mapped[int | None]
    native_height: Mapped[int | None]
    bbox: Mapped[dict[str, Any]]
    #: 资产排序键之一——R3 的哈希 payload 要求 ORDER BY position, created_at, id 三键，
    #: position 本身不唯一。
    position: Mapped[int] = mapped_column(default=0)
    created_at: Mapped[datetime] = mapped_column(default=now)

    __table_args__ = (
        Index("ix_question_assets_question_id", "question_id"),
        Index(
            "uq_question_assets_question_id_option_key",
            "question_id",
            "option_key",
            unique=True,
            postgresql_where=text("option_key IS NOT NULL"),
        ),
    )


class Tag(UUIDPrimaryKey, TenantScoped, Base):
    """决策 1 修正旧缺陷：旧系统 tags 表缺 tenant_id 导致标签全局共享。"""

    __tablename__ = "tags"

    name: Mapped[str]
    created_at: Mapped[datetime] = mapped_column(default=now)

    __table_args__ = (UniqueConstraint("tenant_id", "name"),)


class TagCatalog(UUIDPrimaryKey, TenantScoped, Base):
    """标签目录（按学科/学段分类的候选标签库，供变式生成时限定可用标签）。"""

    __tablename__ = "tag_catalog"

    subject: Mapped[str]
    stage: Mapped[str]
    name: Mapped[str]
    created_at: Mapped[datetime] = mapped_column(default=now)
    #: 阶段 14 R6：目录层级（自引用，父被删则变根）、同级排序、退役时间（退役后不再可选，历史保留）。
    parent_id: Mapped[UUID | None] = mapped_column(ForeignKey("tag_catalog.id", ondelete="SET NULL"))
    sort_order: Mapped[int] = mapped_column(default=0)
    retired_at: Mapped[datetime | None]

    __table_args__ = (
        UniqueConstraint("tenant_id", "subject", "stage", "name"),
        Index("ix_tag_catalog_tenant_id_subject_stage", "tenant_id", "subject", "stage"),
    )


class QuestionTag(TenantScoped, Base):
    __tablename__ = "question_tags"

    question_id: Mapped[UUID] = mapped_column(
        ForeignKey("questions.id", ondelete="CASCADE"), primary_key=True
    )
    tag_id: Mapped[UUID] = mapped_column(ForeignKey("tags.id", ondelete="CASCADE"), primary_key=True)
    #: docs/rebuild/10d §四：``ai`` = 标签分类调用直接挂上的，``manual`` = 教师挂的。
    source: Mapped[TagSource] = mapped_column(
        enum_col(TagSource, "question_tags_source", length=16), default=TagSource.MANUAL
    )

    __table_args__ = (Index("ix_question_tags_tag_id", "tag_id"),)


class QuestionTagSuggestion(UUIDPrimaryKey, TenantScoped, Base):
    """「AI 建议」标签（docs/rebuild/10d §四，决策 28）：标签分类调用给出、但置信度 < 0.7 的候选。

    不挂到题上——教师在审核台一键采纳（转成 ``manual`` 的 ``question_tags``）或忽略（删行）。
    存名字而不是 ``tags.id``：建议的名字这个租户可能还没用过，采纳时才 get-or-create。
    """

    __tablename__ = "question_tag_suggestions"

    question_id: Mapped[UUID] = mapped_column(ForeignKey("questions.id", ondelete="CASCADE"))
    name: Mapped[str]
    confidence: Mapped[float]
    reason: Mapped[str] = mapped_column(default="")
    created_at: Mapped[datetime] = mapped_column(default=now)

    __table_args__ = (UniqueConstraint("question_id", "name"),)


class VariationRun(UUIDPrimaryKey, TenantScoped, CreatedByMixin, Base):
    """变式生成任务：生成器模型 → 规则检查 → 独立审校模型（或单次快速模式），

    由 docs/rebuild/11 §3 的内容哈希门控——``source_snapshot_hash`` 在生成时、
    模型调用全部完成后、教师采用时三次校验，源题在此期间发生变化则拒绝采用。
    ``created_by``（迁移 0015）：发起这次生成的教师，用量归属与合成文档的创建者都需要它；
    教师账号被删除时置空，运行记录本身保留。
    """

    __tablename__ = "variation_runs"

    source_question_id: Mapped[UUID | None] = mapped_column(ForeignKey("questions.id", ondelete="SET NULL"))
    source_snapshot_hash: Mapped[str]
    idempotency_key: Mapped[str]
    quality_mode: Mapped[VariationQualityMode] = mapped_column(
        enum_col(VariationQualityMode, "variation_runs_quality_mode"), default=VariationQualityMode.REVIEWED
    )
    requested_count: Mapped[int]
    difficulty: Mapped[str]
    focus: Mapped[str] = mapped_column(default="")
    instructions: Mapped[str] = mapped_column(default="")
    generator_profile_id: Mapped[UUID | None]
    reviewer_profile_id: Mapped[UUID | None]
    status: Mapped[VariationRunStatus] = mapped_column(
        enum_col(VariationRunStatus, "variation_runs_status"), default=VariationRunStatus.GENERATING
    )
    #: docs/rebuild/11 §2.1（迁移 0015）：题图 DSL 的生成策略，参数在生成请求里无处可存——
    #: ``auto`` 由命题模型按题目是否需要配图自行决定，``never`` 强制本批变式一律不出题图。
    diagram_mode: Mapped[VariationDiagramMode] = mapped_column(
        enum_col(VariationDiagramMode, "variation_runs_diagram_mode", length=16),
        default=VariationDiagramMode.AUTO,
    )
    result_json: Mapped[dict[str, Any] | None]
    error: Mapped[str | None]
    created_at: Mapped[datetime] = mapped_column(default=now)
    updated_at: Mapped[datetime] = mapped_column(default=now, onupdate=now)
    completed_at: Mapped[datetime | None]

    __table_args__ = (
        UniqueConstraint("tenant_id", "idempotency_key"),
        Index("ix_variation_runs_tenant_id_created_at", "tenant_id", "created_at"),
        Index("ix_variation_runs_source_question_id_created_at", "source_question_id", "created_at"),
    )


class VariationCandidate(UUIDPrimaryKey, TenantScoped, Base):
    """一次变式生成任务下的候选题。**候选题不参与检索、组卷、导出**——

    status != 'accepted' 的行由查询层过滤掉，不是靠删除。带独立 tenant_id
    （决策 1：全表 NOT NULL，没有例外），与 run_id → VariationRun.tenant_id 应保持一致，
    由应用层写入时一并赋值，不指望通过 join 推导。
    """

    __tablename__ = "variation_candidates"

    run_id: Mapped[UUID] = mapped_column(ForeignKey("variation_runs.id", ondelete="CASCADE"))
    ordinal: Mapped[int]
    content_json: Mapped[dict[str, Any]] = mapped_column(ORDERED_JSON)
    review_json: Mapped[dict[str, Any]]
    status: Mapped[VariationCandidateStatus] = mapped_column(
        enum_col(VariationCandidateStatus, "variation_candidates_status"),
        default=VariationCandidateStatus.AWAITING_TEACHER,
    )
    promoted_question_id: Mapped[UUID | None] = mapped_column(ForeignKey("questions.id", ondelete="SET NULL"))
    created_at: Mapped[datetime] = mapped_column(default=now)
    updated_at: Mapped[datetime] = mapped_column(default=now, onupdate=now)

    __table_args__ = (
        UniqueConstraint("run_id", "ordinal"),
        Index("ix_variation_candidates_run_id_status", "run_id", "status"),
    )
