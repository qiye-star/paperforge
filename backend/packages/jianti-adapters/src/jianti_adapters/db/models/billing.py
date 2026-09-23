"""billing：模型连接配置与计量计费。移植自 db/schema.ts 的 model_profiles /
model_usage_events / app_settings（docs/rebuild/04 §2.6）。

tenant_quotas 是新表——决策 9「平台统一供给 + 允许自带 Key」需要配额来约束平台供给的
那一侧，自带 Key 的租户不受配额限制（额度是租户自己账号上的事）。
"""

from __future__ import annotations

from datetime import datetime
from typing import Any
from uuid import UUID

from sqlalchemy import ForeignKey, Index, UniqueConstraint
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
from jianti_adapters.db.mixins import TenantScoped, TimestampMixin, UUIDPrimaryKey
from jianti_adapters.db.types import MONEY, PRICE, enum_col
from jianti_core.time import now


class ModelProfile(UUIDPrimaryKey, TenantScoped, TimestampMixin, Base):
    """模型连接配置，API Key 在 secret-box 层加密后存 ciphertext，这里只留密文与掩码。

    ``scope`` 支撑「平台供给 + 允许自带 Key」（决策 9）：platform 行挂在
    jianti_core.types.PLATFORM_TENANT_ID 这个租户下（决策 1：tenant_id 没有 NULL 例外），
    由运营维护，所有租户可用；tenant 行由学校管理员配置，全校可用；personal 行仅教师自己可用。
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

    __table_args__ = (
        Index("ix_model_profiles_tenant_id_enabled", "tenant_id", "enabled"),
        UniqueConstraint("tenant_id", "display_name"),
    )


class UsageRecord(UUIDPrimaryKey, TenantScoped, Base):
    """一次模型调用的用量与成本快照（价格快照独立于 ModelProfile 当前价格，

    防止历史账单因为教师事后改价而改变）。``document_id`` SET NULL——删原卷不影响账单
    （docs/rebuild/04 §4.4）。新增 ``user_id``——多用户场景下需要知道具体是谁产生的用量。
    """

    __tablename__ = "usage_records"

    model_profile_id: Mapped[UUID | None]
    document_id: Mapped[UUID | None] = mapped_column(ForeignKey("documents.id", ondelete="SET NULL"))
    user_id: Mapped[UUID | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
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

    自带 Key 的调用走租户自己的账号额度，不消耗这里的配额。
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
    preferred_region: Mapped[str | None]
    preferred_textbook: Mapped[str | None]
    preferred_grades: Mapped[list[Any]] = mapped_column(default=list)
    updated_at: Mapped[datetime] = mapped_column(default=now, onupdate=now)
