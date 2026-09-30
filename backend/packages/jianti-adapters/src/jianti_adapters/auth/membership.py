"""``jianti_domains.identity.ports.MembershipPort`` 的 SQLAlchemy 实现。

只读——建立/修改成员关系是 14 阶段（邀请、名单导入）的事，本阶段的
``jianti-admin seed-demo`` 直接写库，不经过这个接口。
"""

from __future__ import annotations

from collections.abc import Sequence
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.enums import MembershipStatus, TenantStatus
from jianti_adapters.db.models.identity import Tenant, TenantMember
from jianti_core.types import Role
from jianti_domains.identity.ports import Membership


class SqlMembershipPort:
    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def list_for_user(self, user_id: UUID) -> Sequence[Membership]:
        stmt = (
            select(TenantMember, Tenant.name)
            .join(Tenant, Tenant.id == TenantMember.tenant_id)
            .where(
                TenantMember.user_id == user_id,
                TenantMember.status == MembershipStatus.ACTIVE,
                # 阶段 14 R2：停用/软删除的租户不出现在成员关系里——停用强制的单点。
                Tenant.status == TenantStatus.ACTIVE,
                Tenant.deleted_at.is_(None),
            )
            # 按租户名排序保证稳定顺序——不传 X-Tenant-Id 时取第一个，顺序必须确定
            # （见 jianti_domains.identity.ports.MembershipPort 的 docstring）。
            .order_by(Tenant.name)
        )
        rows = (await self._session.execute(stmt)).all()
        return [
            Membership(tenant_id=member.tenant_id, tenant_name=tenant_name, role=Role(member.role.value))
            for member, tenant_name in rows
        ]

    async def list_blocked_tenant_ids(self, user_id: UUID) -> set[UUID]:
        """用户有有效成员关系、但租户已停用/软删除的租户 id。

        与 ``list_for_user`` 互补：``current_tenant`` 靠它区分"哪都没加入"（403 forbidden）、
        "空间被停用"（403 tenant_disabled）与"不是成员"（404）。
        """
        stmt = (
            select(TenantMember.tenant_id)
            .join(Tenant, Tenant.id == TenantMember.tenant_id)
            .where(
                TenantMember.user_id == user_id,
                TenantMember.status == MembershipStatus.ACTIVE,
                (Tenant.status != TenantStatus.ACTIVE) | Tenant.deleted_at.is_not(None),
            )
        )
        return set((await self._session.execute(stmt)).scalars().all())
