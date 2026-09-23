"""identity：租户与用户。docs/rebuild/04 §2.1，docs/rebuild/05 §依赖清单。

新增域——旧系统只有隐式的单租户 owner_id='local-demo'。tenants / users / tenant_members
是 docs/rebuild/05 认证阶段的硬前提："04 验收通过（tenants / users / tenant_members 表已存在）"。
"""

from __future__ import annotations

from uuid import UUID

from sqlalchemy import ForeignKey, Index, text
from sqlalchemy.orm import Mapped, mapped_column

from jianti_adapters.db.base import Base
from jianti_adapters.db.enums import (
    MembershipRole,
    MembershipStatus,
    TenantKind,
    TenantStatus,
    UserPool,
    UserStatus,
)
from jianti_adapters.db.mixins import TimestampMixin, UUIDPrimaryKey
from jianti_adapters.db.types import enum_col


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

    __table_args__ = (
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
