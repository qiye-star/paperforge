"""billing：模型连接配置与计量计费。移植自 db/schema.ts 的 model_profiles /
model_usage_events / app_settings（docs/rebuild/04 §2.6）。

tenant_quotas 是新表——决策 9「平台统一供给 + 允许自带 Key」需要配额来约束平台供给的
那一侧，自带 Key 的租户不受配额限制（额度是租户自己账号上的事）。
"""

from __future__ import annotations

from datetime import datetime
from typing import Any
from uuid import UUID

from sqlalchemy import CheckConstraint, ForeignKey, Index, UniqueConstraint, text
from sqlalchemy.orm import Mapped, mapped_column

from jianti_adapters.db.base import Base
from jianti_adapters.db.enums import (
    ModelProfileScope,
    ModelProtocol,
    ModelTestStatus,
    QuotaOnExceed,
    QuotaPeriod,
    TeacherMode,
    UsagePurpose,
)
from jianti_adapters.db.mixins import CreatedByMixin, TenantScoped, TimestampMixin, UUIDPrimaryKey
from jianti_adapters.db.types import MONEY, PRICE, enum_col
from jianti_core.time import now


class ModelProfile(UUIDPrimaryKey, TenantScoped, CreatedByMixin, TimestampMixin, Base):
    """模型连接配置，API Key 在 secret-box 层加密后存 ciphertext，这里只留密文与掩码。

    ``scope`` 支撑「平台供给 + 允许自带 Key」（决策 9）：platform 行挂在
    jianti_core.types.PLATFORM_TENANT_ID 这个租户下（决策 1：tenant_id 没有 NULL 例外），
    由运营维护，所有租户可用；tenant 行由学校管理员配置，全校可用；personal 行仅教师自己可用。

    ``created_by``（07 阶段新增，迁移 0004）——``scope='personal'`` 的语义就是「仅本人可用」，
    没有这一列就没有任何地方记录「这是哪位教师的个人配置」，教师的 ◐ 细粒度权限判定
    （``jianti_domains.billing.access``）在数据层无从落地。约定：``scope='personal'`` 时
    应用层要求非空；``scope`` 是 ``tenant``/``platform`` 时允许为空（记录创建者仅供参考，
    授权判定不看它）。不加 CHECK 约束校验这条约定，避免与下面两条部分唯一索引的谓词纠缠。
    """

    __tablename__ = "model_profiles"

    display_name: Mapped[str]
    provider: Mapped[ModelProtocol] = mapped_column(enum_col(ModelProtocol, "model_profiles_provider"))
    scope: Mapped[ModelProfileScope] = mapped_column(
        enum_col(ModelProfileScope, "model_profiles_scope"), default=ModelProfileScope.PERSONAL
    )
    base_url: Mapped[str]
    model: Mapped[str]
    api_key_ciphertext: Mapped[str | None]
    api_key_iv: Mapped[str | None]
    api_key_mask: Mapped[str | None]
    is_multimodal: Mapped[bool] = mapped_column(default=True)
    enabled: Mapped[bool] = mapped_column(default=True)
    timeout_ms: Mapped[int] = mapped_column(default=90000)
    input_price_per_million: Mapped[Any | None] = mapped_column(PRICE)
    output_price_per_million: Mapped[Any | None] = mapped_column(PRICE)
    cached_input_price_per_million: Mapped[Any | None] = mapped_column(PRICE)
    cached_output_price_per_million: Mapped[Any | None] = mapped_column(PRICE)
    last_test_status: Mapped[ModelTestStatus | None] = mapped_column(
        enum_col(ModelTestStatus, "model_profiles_last_test_status")
    )
    last_test_message: Mapped[str | None]
    last_tested_at: Mapped[datetime | None]
    #: 阶段 14 R6：平台默认模型。全库至多一行 ``scope='platform' AND is_default``（部分唯一索引）。
    is_default: Mapped[bool] = mapped_column(default=False)

    __table_args__ = (
        Index("ix_model_profiles_tenant_id_enabled", "tenant_id", "enabled"),
        Index(
            "uq_model_profiles_platform_default",
            "is_default",
            unique=True,
            postgresql_where=text("is_default AND scope = 'platform'"),
        ),
        # 原来的 UniqueConstraint("tenant_id", "display_name")（迁移 0001）在有了 personal
        # scope 之后立刻是 bug：同校两位教师都想把自己的配置叫"默认视觉模型"，第二位会撞 409。
        # 拆成两条部分唯一索引，谓词按 created_by 是否为空二选一，互不重叠：
        # platform/tenant scope（没有个人创建者）在同租户内仍要求 display_name 唯一；
        # personal scope 则要求 (tenant_id, created_by, display_name) 唯一——同一位教师不能
        # 建两条同名配置，但不同教师可以重名。
        Index(
            "uq_model_profiles_tenant_id_display_name_shared",
            "tenant_id",
            "display_name",
            unique=True,
            postgresql_where=text("created_by IS NULL"),
        ),
        Index(
            "uq_model_profiles_tenant_id_created_by_display_name",
            "tenant_id",
            "created_by",
            "display_name",
            unique=True,
            postgresql_where=text("created_by IS NOT NULL"),
        ),
    )


class UsageRecord(UUIDPrimaryKey, TenantScoped, Base):
    """一次模型调用的用量与成本快照（价格快照独立于 ModelProfile 当前价格，

    防止历史账单因为教师事后改价而改变）。``document_id`` SET NULL——删原卷不影响账单
    （docs/rebuild/04 §4.4）。新增 ``user_id``——多用户场景下需要知道具体是谁产生的用量。

    ``scope``（07 阶段新增，迁移 0004）——快照调用当时 ``model_profiles.scope`` 的值，
    不是外键指回 profile 再 JOIN 读：``model_profile_id`` 故意没有外键（下方注释），
    profile 被删除后 JOIN 会丢行，导致配额的"只对 scope='platform' 计费计额"
    （docs/rebuild/07 §5.1）被静默低估；而且 profile 的 scope 本身可变，JOIN 读到的是
    **当前**值而不是**调用当时**的值，与同表四个单价列、``provider``、``model``
    全部快照的设计自相矛盾。补上之后 ``usage_records`` 是完全自描述的账单行。

    ``tenant_id`` 是**消费方租户**，不是 profile 所属租户——用 platform scope 的 profile
    时 profile 挂在 ``PLATFORM_TENANT_ID`` 下，但用量必须记在发起调用的租户名下，
    否则配额无法按租户计算（docs/rebuild/07 执行记录）。
    """

    __tablename__ = "usage_records"

    model_profile_id: Mapped[UUID | None]
    document_id: Mapped[UUID | None] = mapped_column(ForeignKey("documents.id", ondelete="SET NULL"))
    user_id: Mapped[UUID | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    scope: Mapped[ModelProfileScope] = mapped_column(enum_col(ModelProfileScope, "usage_records_scope"))
    page_number: Mapped[int | None]
    page_count: Mapped[int] = mapped_column(default=1)
    purpose: Mapped[UsagePurpose] = mapped_column(enum_col(UsagePurpose, "usage_records_purpose"))
    provider: Mapped[str]
    model: Mapped[str]
    input_tokens: Mapped[int] = mapped_column(default=0)
    output_tokens: Mapped[int] = mapped_column(default=0)
    cached_input_tokens: Mapped[int] = mapped_column(default=0)
    cached_output_tokens: Mapped[int] = mapped_column(default=0)
    input_price_per_million: Mapped[Any | None] = mapped_column(PRICE)
    output_price_per_million: Mapped[Any | None] = mapped_column(PRICE)
    cached_input_price_per_million: Mapped[Any | None] = mapped_column(PRICE)
    cached_output_price_per_million: Mapped[Any | None] = mapped_column(PRICE)
    cost_cny: Mapped[Any | None] = mapped_column(MONEY)
    created_at: Mapped[datetime] = mapped_column(default=now)

    __table_args__ = (
        Index("ix_usage_records_tenant_id_created_at", "tenant_id", "created_at"),
        Index("ix_usage_records_model_profile_id_created_at", "model_profile_id", "created_at"),
        Index("ix_usage_records_document_id", "document_id"),
    )


class TenantQuota(UUIDPrimaryKey, TenantScoped, Base):
    """新表：租户的 token / 页数 / 题数配额与周期（决策 9）。只约束平台供给的那一侧——

    自带 Key 的调用走租户自己的账号额度，不消耗这里的配额。``UNIQUE(tenant_id, period)``
    允许同一租户同时有 day 与 month 两行，``jianti_domains.billing.quota`` 的配额检查
    要两行都查，不能假定只有一行。四个上限列 ``NULL`` 表示无限，不是 0。

    ``reset_at``——**纯展示字段，不参与配额检查**。真实的配额窗口一律由
    ``jianti_domains.billing.periods.period_bounds(period, now())`` 现算（半开区间，
    固定 Asia/Shanghai 偏移），不读这一列：存一个会与真实窗口静默漂移的冗余事实，正是
    docs/rebuild/04 R4「时间戳整体审计」那一类 bug 的标准配方。写配额的端点在保存时用
    ``period_bounds(period, now())[1]`` 算好写进来，`GET /usage/quota` 单纯回显它，
    给前端一个"下次几号刷新"的提示，不承担任何计算职责。
    """

    __tablename__ = "tenant_quotas"

    period: Mapped[QuotaPeriod] = mapped_column(enum_col(QuotaPeriod, "tenant_quotas_period"))
    max_input_tokens: Mapped[int | None]
    max_output_tokens: Mapped[int | None]
    max_pages: Mapped[int | None]
    max_variations: Mapped[int | None]
    reset_at: Mapped[datetime]
    on_exceed: Mapped[QuotaOnExceed] = mapped_column(
        enum_col(QuotaOnExceed, "tenant_quotas_on_exceed"), default=QuotaOnExceed.BLOCK
    )

    __table_args__ = (UniqueConstraint("tenant_id", "period"),)


class TenantSettings(TenantScoped, Base):
    """从 app_settings 移植，主键从单例 owner_id 变成 tenant_id——每个租户一份设置。"""

    __tablename__ = "tenant_settings"

    #: docs/rebuild/04 §6 的 TenantScoped 代码样例统一用 RESTRICT——即便这里是主键，
    #: 也不破例改成 CASCADE：删除租户前必须先显式清空其设置行，不允许静默级联。
    tenant_id: Mapped[UUID] = mapped_column(
        ForeignKey("tenants.id", ondelete="RESTRICT"), primary_key=True
    )
    teacher_mode: Mapped[TeacherMode] = mapped_column(
        enum_col(TeacherMode, "tenant_settings_teacher_mode"), default=TeacherMode.PERSONAL
    )
    selected_model_profile_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("model_profiles.id", ondelete="SET NULL")
    )
    extraction_concurrency: Mapped[int] = mapped_column(default=2)
    extraction_paused: Mapped[bool] = mapped_column(default=False)
    extraction_pause_reason: Mapped[str | None]
    extraction_paused_at: Mapped[datetime | None]
    extraction_failure_streak: Mapped[int] = mapped_column(default=0)
    #: 迁移 0017（docs/plan/13 R6/R20）：批改队列的租户级并发与熔断，与上面五列识题的各自独立——
    #: 批改连续失败只暂停批改，不会暂停识题。
    grading_concurrency: Mapped[int] = mapped_column(default=4)
    grading_paused: Mapped[bool] = mapped_column(default=False)
    grading_pause_reason: Mapped[str | None]
    grading_paused_at: Mapped[datetime | None]
    grading_failure_streak: Mapped[int] = mapped_column(default=0)
    preferred_region: Mapped[str | None]
    preferred_textbook: Mapped[str | None]
    preferred_grades: Mapped[list[Any]] = mapped_column(default=list)
    updated_at: Mapped[datetime] = mapped_column(default=now, onupdate=now)

    #: 迁移 0005（docs/rebuild/08 T9）：1..100 此前只写在文档里，没有任何东西真正拦住
    #: 越界值。
    __table_args__ = (
        CheckConstraint(
            "extraction_concurrency BETWEEN 1 AND 100",
            name="extraction_concurrency_range",
        ),
        #: 迁移 0017：批改并发同一个 1..100 范围。
        CheckConstraint(
            "grading_concurrency BETWEEN 1 AND 100",
            name="grading_concurrency_range",
        ),
    )
