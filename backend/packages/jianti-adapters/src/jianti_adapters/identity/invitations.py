"""邀请服务（阶段 14 A4，docs/plan/14 R3）：创建 / 撤销 / 列出 / 登录时自动接受。

流程：``create`` 先做全部校验与 Casdoor 调用，**最后**才写库——未配置 Casdoor 管理凭据时在
任何写入之前就抛 503（不留半成品）；Casdoor 建号成功而本地写入失败（并发抢同一邮箱的极小窗口）
留下的是一个无害的孤儿 Casdoor 账号，下次同邮箱邀请会按邮箱找到并复用它。

``accept_pending_for_user`` 由 ``/auth/exchange`` 与 ``/auth/refresh`` 在 upsert_user 之后调用：
**只**按创建邀请时记下的 ``casdoor_id`` 匹配未过期的待接受邀请，写入 ``tenant_members``（终审 I1）。
不按邮箱匹配：Casdoor 的资料邮箱用户自己能改、不验证，按邮箱接受等于谁把邮箱改成被邀请人的就能进校。
所以 ``create`` 必须存下 ``casdoor_id``——新建账号用建号回读的 id，已有账号用按邮箱查到的 id；两者都拿不到
就在写库前抛 ``CasdoorAdminError``，绝不留一条「谁都接不了、或只能按邮箱接」的邀请。
"""

from __future__ import annotations

import re
import secrets
from collections.abc import Sequence
from dataclasses import dataclass, field
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.enums import InvitationStatus, MembershipRole, MembershipStatus, UserPool
from jianti_adapters.db.models.identity import Invitation, TenantMember, User
from jianti_core.errors import (
    CasdoorAdminError,
    CasdoorAdminUnavailableError,
    InvitationExistsError,
    InvitationExpiredError,
    InvitationNotFoundError,
)
from jianti_core.time import now
from jianti_domains.identity.invitations import (
    InvitationState,
    default_expires_at,
    generate_initial_password,
    generate_token,
    hash_token,
    is_expired,
    next_state_on_revoke,
    normalize_email,
)
from jianti_domains.identity.ports import CasdoorAdminPort

_USERNAME_UNSAFE = re.compile(r"[^a-z0-9._-]+")


@dataclass(frozen=True, slots=True)
class InvitationCreated:
    invitation: Invitation
    #: 邀请令牌明文，只此一次（库里只有哈希）。
    token: str
    #: 新建 Casdoor 账号时的一次性初始密码；账号已存在时为 ``None``。**绝不落库、不进日志、不进 repr。**
    initial_password: str | None = field(repr=False)
    casdoor_username: str | None


def _username_for(email: str) -> str:
    local = _USERNAME_UNSAFE.sub("", email.split("@", 1)[0]) or "user"
    return f"{local[:24]}-{secrets.token_hex(2)}"


def _state(invitation: Invitation) -> InvitationState:
    return InvitationState(invitation.status.value)


async def _expire_stale(session: AsyncSession, tenant_id: UUID, email: str | None = None) -> None:
    """把已过期仍 pending 的行落成 expired（同时腾出 (租户, 邮箱) 唯一 pending 的名额）。"""
    stmt = select(Invitation).where(
        Invitation.tenant_id == tenant_id,
        Invitation.status == InvitationStatus.PENDING,
        Invitation.expires_at <= now(),
    )
    if email is not None:
        stmt = stmt.where(Invitation.email == email)
    for row in (await session.execute(stmt)).scalars():
        row.status = InvitationStatus.EXPIRED
    await session.flush()


class InvitationService:
    async def create(
        self,
        session: AsyncSession,
        casdoor_admin: CasdoorAdminPort | None,
        *,
        tenant_id: UUID,
        email: str,
        role: MembershipRole,
        invited_by: UUID | None,
        organization: str,
    ) -> InvitationCreated:
        if casdoor_admin is None:
            raise CasdoorAdminUnavailableError()

        normalized = normalize_email(email)
        await _expire_stale(session, tenant_id, normalized)
        existing = (
            await session.execute(
                select(Invitation.id).where(
                    Invitation.tenant_id == tenant_id,
                    Invitation.email == normalized,
                    Invitation.status == InvitationStatus.PENDING,
                )
            )
        ).scalar_one_or_none()
        if existing is not None:
            raise InvitationExistsError()

        # 先 Casdoor 后本地：Casdoor 失败（含未配置的桩）时本地什么都没写。
        ref = await casdoor_admin.find_user_by_email(organization, normalized)
        initial_password: str | None = None
        username: str | None = None
        if ref is None:
            initial_password = generate_initial_password()
            ref = await casdoor_admin.create_user(
                organization=organization,
                username=_username_for(normalized),
                display_name=normalized.split("@", 1)[0],
                email=normalized,
                password=initial_password,
            )
            username = ref.username
        if not ref.casdoor_id:
            # 接受只认 ``casdoor_id``（I1）：拿不到就不建这条邀请，而不是存一条只能靠邮箱接受的。
            raise CasdoorAdminError(reason="missing_user_id")

        token = generate_token()
        invitation = Invitation(
            tenant_id=tenant_id,
            email=normalized,
            role=role,
            token_hash=hash_token(token),
            status=InvitationStatus.PENDING,
            expires_at=default_expires_at(now()),
            invited_by=invited_by,
            casdoor_id=ref.casdoor_id,
        )
        session.add(invitation)
        try:
            await session.flush()
        except IntegrityError:
            await session.rollback()
            raise InvitationExistsError() from None
        return InvitationCreated(
            invitation=invitation, token=token, initial_password=initial_password, casdoor_username=username
        )

    async def revoke(self, session: AsyncSession, *, tenant_id: UUID, invitation_id: UUID) -> Invitation:
        invitation = (
            await session.execute(
                select(Invitation).where(Invitation.id == invitation_id, Invitation.tenant_id == tenant_id)
            )
        ).scalar_one_or_none()
        if invitation is None:
            raise InvitationNotFoundError()
        try:
            next_state_on_revoke(_state(invitation), invitation.expires_at, now())
        except InvitationExpiredError:
            invitation.status = InvitationStatus.EXPIRED
            await session.commit()  # 过期落库要保留，不能随异常回滚
            raise
        invitation.status = InvitationStatus.REVOKED
        await session.flush()
        return invitation

    async def list_for_tenant(
        self, session: AsyncSession, *, tenant_id: UUID, status: InvitationStatus | None = None
    ) -> Sequence[Invitation]:
        await _expire_stale(session, tenant_id)
        stmt = select(Invitation).where(Invitation.tenant_id == tenant_id)
        if status is not None:
            stmt = stmt.where(Invitation.status == status)
        stmt = stmt.order_by(Invitation.created_at.desc(), Invitation.id)
        return list((await session.execute(stmt)).scalars())

    async def accept_pending_for_user(self, session: AsyncSession, user: User) -> list[Invitation]:
        """登录时调用。只对业务池用户生效；返回本次被接受的邀请。"""
        if user.pool is not UserPool.BIZ:
            return []
        # 只认创建时存下的 Casdoor 账号 id（I1）；同邮箱的另一个账号不被接纳。
        pending = list(
            (
                await session.execute(
                    select(Invitation)
                    .where(
                        Invitation.status == InvitationStatus.PENDING,
                        Invitation.casdoor_id == user.casdoor_id,
                    )
                    .order_by(Invitation.created_at, Invitation.id)
                )
            ).scalars()
        )
        moment = now()
        accepted: list[Invitation] = []
        for invitation in pending:
            if is_expired(invitation.expires_at, moment):
                invitation.status = InvitationStatus.EXPIRED
                continue
            member = await session.get(TenantMember, (invitation.tenant_id, user.id))
            if member is None:
                session.add(
                    TenantMember(
                        tenant_id=invitation.tenant_id,
                        user_id=user.id,
                        role=invitation.role,
                        status=MembershipStatus.ACTIVE,
                    )
                )
            elif member.status is MembershipStatus.INVITED:
                member.status = MembershipStatus.ACTIVE
                member.role = invitation.role
            # ACTIVE：保持现有角色；DISABLED：保持停用（邀请不能绕过停用）。
            invitation.status = InvitationStatus.ACCEPTED
            invitation.accepted_user_id = user.id
            invitation.accepted_at = moment
            accepted.append(invitation)
        await session.flush()
        return accepted
