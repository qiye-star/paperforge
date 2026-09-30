"""identity：租户与用户。docs/rebuild/04 §2.1，docs/rebuild/05 §依赖清单。

新增域——旧系统只有隐式的单租户 owner_id='local-demo'。tenants / users / tenant_members
是 docs/rebuild/05 认证阶段的硬前提："04 验收通过（tenants / users / tenant_members 表已存在）"。
"""

from __future__ import annotations

from datetime import datetime
from typing import Any
from uuid import UUID

from sqlalchemy import ForeignKey, Index, String, text
from sqlalchemy.orm import Mapped, mapped_column

from jianti_adapters.db.base import Base
from jianti_adapters.db.enums import (
    InvitationStatus,
    MembershipRole,
    MembershipStatus,
    TenantKind,
    TenantStatus,
    UserPool,
    UserStatus,
)
from jianti_adapters.db.mixins import TenantScoped, TimestampMixin, UUIDPrimaryKey
from jianti_adapters.db.types import enum_col
from jianti_core.time import now


class Tenant(UUIDPrimaryKey, TimestampMixin, Base):
    """学校或个人空间。kind='platform' 的那一行是平台公共题库的挂靠点

    （docs/rebuild/04 决策 1：tenant_id 全表 NOT NULL，没有 NULL 表示平台级的例外——
    平台级数据就挂在这个租户下）。它的 id 固定为
    jianti_core.types.PLATFORM_TENANT_ID，由 Alembic 迁移 0003 播种，且用下面的
    部分唯一索引保证全库只能有这一行 kind='platform'。
    """

    __tablename__ = "tenants"

    name: Mapped[str]
    kind: Mapped[TenantKind] = mapped_column(enum_col(TenantKind, "tenants_kind"))
    status: Mapped[TenantStatus] = mapped_column(
        enum_col(TenantStatus, "tenants_status"), default=TenantStatus.ACTIVE
    )
    casdoor_org: Mapped[str | None]
    #: 阶段 14 R1：软删除时间。软删除 = 同时把 ``status`` 置 ``disabled``（枚举不变）；
    #: 90 天后由 ``jianti-admin purge-tenants`` 真删。
    deleted_at: Mapped[datetime | None]

    __table_args__ = (
        Index("ix_tenants_deleted_at", "deleted_at", postgresql_where=text("deleted_at IS NOT NULL")),
        Index(
            "uq_tenants_platform_singleton",
            "kind",
            unique=True,
            postgresql_where=text("kind = 'platform'"),
        ),
    )


class User(UUIDPrimaryKey, TimestampMixin, Base):
    """Casdoor 用户的本地镜像。**不带 tenant_id**——运营池用户（pool='ops'）不属于任何租户，

    见 docs/rebuild/01 §2.1；业务池用户的租户归属由 TenantMember 表达（一个用户可以
    同时在多个租户里有成员身份，例如兼任多校的教师）。只镜像认证与显示必需的字段，
    docs/rebuild/05：「不要把密码、手机号等敏感字段镜像到本地」。
    """

    __tablename__ = "users"

    casdoor_id: Mapped[str] = mapped_column(unique=True)
    email: Mapped[str | None]
    display_name: Mapped[str]
    pool: Mapped[UserPool] = mapped_column(enum_col(UserPool, "users_pool"))
    status: Mapped[UserStatus] = mapped_column(
        enum_col(UserStatus, "users_status"), default=UserStatus.ACTIVE
    )


class TenantMember(TimestampMixin, Base):
    """用户在某个租户内的角色。复合主键——一个用户在同一租户只有一条成员记录，

    但可以在不同租户各有一条（同一用户兼任多校）。
    """

    __tablename__ = "tenant_members"

    #: docs/rebuild/04 §6 的 TenantScoped 代码样例统一用 RESTRICT——即便这里是复合主键，
    #: 也不破例改成 CASCADE：删除租户前必须先显式清空其成员关系，不允许静默级联。
    tenant_id: Mapped[UUID] = mapped_column(ForeignKey("tenants.id", ondelete="RESTRICT"), primary_key=True)
    user_id: Mapped[UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    role: Mapped[MembershipRole] = mapped_column(enum_col(MembershipRole, "tenant_members_role"))
    status: Mapped[MembershipStatus] = mapped_column(
        enum_col(MembershipStatus, "tenant_members_status"), default=MembershipStatus.ACTIVE
    )

    __table_args__ = (Index("ix_tenant_members_user_id", "user_id"),)


class Invitation(UUIDPrimaryKey, TenantScoped, TimestampMixin, Base):
    """阶段 14 R6：加入某租户的邀请。只存令牌的哈希（``token_hash``，SHA-256 十六进制），

    明文令牌只在创建时返回一次。``casdoor_id`` 是为该邀请预建的 Casdoor 用户。
    同一租户同一邮箱同时至多一条 pending（部分唯一索引）。
    """

    __tablename__ = "invitations"

    email: Mapped[str] = mapped_column(String(320))
    role: Mapped[MembershipRole] = mapped_column(enum_col(MembershipRole, "invitations_role"))
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    status: Mapped[InvitationStatus] = mapped_column(
        enum_col(InvitationStatus, "invitations_status"), default=InvitationStatus.PENDING
    )
    expires_at: Mapped[datetime]
    invited_by: Mapped[UUID | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    accepted_user_id: Mapped[UUID | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    accepted_at: Mapped[datetime | None]
    casdoor_id: Mapped[str | None] = mapped_column(String(255))

    __table_args__ = (
        Index(
            "uq_invitations_tenant_id_email_pending",
            "tenant_id",
            "email",
            unique=True,
            postgresql_where=text("status = 'pending'"),
        ),
    )


class AuditLog(UUIDPrimaryKey, TenantScoped, Base):
    """阶段 14 R7：关键操作审计。``tenant_id`` = 被操作的租户；平台级动作用 PLATFORM_TENANT_ID。

    只追加、不更新，所以没有 ``updated_at``。
    """

    __tablename__ = "audit_logs"

    actor_user_id: Mapped[UUID | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    actor_pool: Mapped[UserPool] = mapped_column(enum_col(UserPool, "audit_logs_actor_pool"))
    action: Mapped[str] = mapped_column(String(64))
    target_type: Mapped[str] = mapped_column(String(32))
    target_id: Mapped[str | None] = mapped_column(String(64))
    detail: Mapped[dict[str, Any]] = mapped_column(default=dict)
    created_at: Mapped[datetime] = mapped_column(default=now)

    __table_args__ = (
        Index("ix_audit_logs_tenant_id_created_at", "tenant_id", text("created_at DESC")),
        Index("ix_audit_logs_action", "action"),
    )
