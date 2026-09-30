"""运营端用户目录（阶段 14 B2）：跨租户分页查询用户及其成员关系，翻转 ``users.status``。

只 flush，不提交——事务边界在请求的 ``get_session``。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any
from uuid import UUID

from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.enums import MembershipRole, MembershipStatus, UserPool, UserStatus
from jianti_adapters.db.models.identity import Tenant, TenantMember, User
from jianti_core.time import now


@dataclass(frozen=True, slots=True)
class UserMembershipRow:
    tenant_id: UUID
    tenant_name: str
    role: MembershipRole
    status: MembershipStatus


@dataclass(frozen=True, slots=True)
class UserDirectoryRow:
    user: User
    memberships: tuple[UserMembershipRow, ...]


def _filtered(
    stmt: Any,
    *,
    q: str | None,
    tenant_id: UUID | None,
    pool: UserPool | None,
    status: UserStatus | None,
) -> Any:
    if q:
        needle = q.strip().lower()
        if needle:
            stmt = stmt.where(
                or_(
                    func.lower(func.coalesce(User.email, "")).contains(needle, autoescape=True),
                    func.lower(User.display_name).contains(needle, autoescape=True),
                )
            )
    if tenant_id is not None:
        stmt = stmt.where(
            User.id.in_(select(TenantMember.user_id).where(TenantMember.tenant_id == tenant_id))
        )
    if pool is not None:
        stmt = stmt.where(User.pool == pool)
    if status is not None:
        stmt = stmt.where(User.status == status)
    return stmt


class SqlUsersRepository:
    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def list_page(
        self,
        *,
        q: str | None,
        tenant_id: UUID | None,
        pool: UserPool | None,
        status: UserStatus | None,
        page: int,
        page_size: int,
    ) -> tuple[list[UserDirectoryRow], int]:
        total = (
            await self._session.execute(
                _filtered(
                    select(func.count()).select_from(User), q=q, tenant_id=tenant_id, pool=pool, status=status
                )
            )
        ).scalar_one()
        stmt = (
            _filtered(select(User), q=q, tenant_id=tenant_id, pool=pool, status=status)
            .order_by(User.created_at.desc(), User.id)
            .limit(page_size)
            .offset((page - 1) * page_size)
        )
        users = list((await self._session.execute(stmt)).scalars().all())
        by_user: dict[UUID, list[UserMembershipRow]] = {u.id: [] for u in users}
        if users:
            member_stmt = (
                select(TenantMember, Tenant.name)
                .join(Tenant, Tenant.id == TenantMember.tenant_id)
                .where(TenantMember.user_id.in_(list(by_user)))
                .order_by(Tenant.name, TenantMember.tenant_id)
            )
            for member, tenant_name in (await self._session.execute(member_stmt)).all():
                by_user[member.user_id].append(
                    UserMembershipRow(member.tenant_id, tenant_name, member.role, member.status)
                )
        return [UserDirectoryRow(u, tuple(by_user[u.id])) for u in users], total

    async def get(self, user_id: UUID) -> User | None:
        return (await self._session.execute(select(User).where(User.id == user_id))).scalar_one_or_none()

    async def first_membership_tenant_id(self, user_id: UUID) -> UUID | None:
        stmt = (
            select(TenantMember.tenant_id)
            .where(TenantMember.user_id == user_id)
            .order_by(TenantMember.created_at, TenantMember.tenant_id)
            .limit(1)
        )
        return (await self._session.execute(stmt)).scalar_one_or_none()

    async def set_status(self, user: User, status: UserStatus) -> None:
        user.status = status
        user.updated_at = now()
        await self._session.flush()
