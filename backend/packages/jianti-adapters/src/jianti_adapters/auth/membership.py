"""``jianti_domains.identity.ports.MembershipPort`` 的 SQLAlchemy 实现。

只读——建立/修改成员关系是 14 阶段（邀请、名单导入）的事，本阶段的
``jianti-admin seed-demo`` 直接写库，不经过这个接口。
"""

from __future__ import annotations

from collections.abc import Sequence
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.enums import MembershipStatus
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
            .where(TenantMember.user_id == user_id, TenantMember.status == MembershipStatus.ACTIVE)
            # 按租户名排序保证稳定顺序——不传 X-Tenant-Id 时取第一个，顺序必须确定
            # （见 jianti_domains.identity.ports.MembershipPort 的 docstring）。
            .order_by(Tenant.name)
        )
        rows = (await self._session.execute(stmt)).all()
        return [
            Membership(tenant_id=member.tenant_id, tenant_name=tenant_name, role=Role(member.role.value))
            for member, tenant_name in rows
        ]
