"""``/platform/users``：运营端用户目录与停用/启用（阶段 14 B2，R2/R7）。

停用只翻转 ``users.status``（下一个请求即 403 ``account_disabled``，见 deps A2）；
Casdoor 侧 ``isForbidden`` 同步为尽力而为——本地提交之后再调，失败或未配置只体现在
``casdoorSynced=false``，不回滚、不报错。
"""

from __future__ import annotations

import logging
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.auth.claims import TokenClaims
from jianti_adapters.db.enums import UserPool, UserStatus
from jianti_adapters.identity.password_reset import resolve_casdoor_username
from jianti_adapters.platform.users_repository import SqlUsersRepository
from jianti_api.audit import audit
from jianti_api.deps import get_casdoor_admin, get_session, require_ops
from jianti_api.pagination import Page, Pagination
from jianti_api.platform_user_schemas import (
    PlatformUserListParams,
    PlatformUserMembershipOut,
    PlatformUserOut,
    PlatformUserStatusOut,
)
from jianti_core.config import settings
from jianti_core.errors import CannotDisableSelfError, JiantiError, NotFoundError
from jianti_core.types import PLATFORM_TENANT_ID
from jianti_domains.audit import AuditAction
from jianti_domains.identity.ports import CasdoorAdminPort

router = APIRouter(prefix="/platform", tags=["platform"], dependencies=[Depends(require_ops)])

_logger = logging.getLogger(__name__)


@router.get(
    "/users",
    response_model=Page[PlatformUserOut],
    status_code=200,
    operation_id="listPlatformUsers",
    summary="运营端用户列表",
)
async def list_platform_users(
    params: Annotated[PlatformUserListParams, Query()],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> Page[PlatformUserOut]:
    rows, total = await SqlUsersRepository(session).list_page(
        q=params.q,
        tenant_id=params.tenant_id,
        pool=params.pool,
        status=params.status,
        page=params.page,
        page_size=params.page_size,
    )
    items = [
        PlatformUserOut(
            id=row.user.id,
            casdoor_id=row.user.casdoor_id,
            email=row.user.email,
            display_name=row.user.display_name,
            pool=row.user.pool,
            status=row.user.status,
            created_at=row.user.created_at,
            memberships=[
                PlatformUserMembershipOut(
                    tenant_id=m.tenant_id, tenant_name=m.tenant_name, role=m.role, status=m.status
                )
                for m in row.memberships
            ],
        )
        for row in rows
    ]
    return Page[PlatformUserOut](items=items, pagination=Pagination.build(params, total))


async def _sync_casdoor(
    casdoor_admin: CasdoorAdminPort,
    user_id: UUID,
    *,
    email: str | None,
    casdoor_id: str,
    pool: UserPool,
    forbidden: bool,
) -> bool:
    """尽力而为：任何失败都只返回 False。先按 ``casdoor_id`` 在对应池里查用户名（没邮箱的学生账号也能同步），
    查不到再按邮箱回查并核对 id 一致，然后才动手。"""
    organization = settings.casdoor_org_ops if pool == UserPool.OPS else settings.casdoor_org_biz
    try:
        username = await resolve_casdoor_username(
            casdoor_admin, organization=organization, casdoor_id=casdoor_id, email=email
        )
        if username is None:
            return False
        await casdoor_admin.set_forbidden(organization, username, forbidden)
    except JiantiError:
        # 含未配置管理凭据（503）与上游失败（502）：本地状态已生效，不当作错误。
        return False
    except Exception:
        _logger.warning("casdoor_forbidden_sync_failed", extra={"user_id": str(user_id)})
        return False
    return True


async def _change_status(
    user_id: UUID,
    *,
    target: UserStatus,
    claims: TokenClaims,
    session: AsyncSession,
    casdoor_admin: CasdoorAdminPort,
) -> PlatformUserStatusOut:
    repo = SqlUsersRepository(session)
    user = await repo.get(user_id)
    if user is None:
        raise NotFoundError()
    disabling = target == UserStatus.DISABLED
    if disabling and user.casdoor_id == claims.sub:
        raise CannotDisableSelfError()
    if user.status != target:
        await repo.set_status(user, target)
        tenant_id = await repo.first_membership_tenant_id(user.id) or PLATFORM_TENANT_ID
        await audit(
            session,
            claims,
            tenant_id=tenant_id,
            action=AuditAction.USER_DISABLE if disabling else AuditAction.USER_ENABLE,
            target_type="user",
            target_id=user.id,
        )
    # 提交会让 ORM 对象过期，先取出后面要用的值。
    uid, email, casdoor_id, pool = user.id, user.email, user.casdoor_id, user.pool
    # 本地状态先提交，再碰 Casdoor：外部调用失败不应回滚本地停用。
    await session.commit()
    synced = await _sync_casdoor(
        casdoor_admin, uid, email=email, casdoor_id=casdoor_id, pool=pool, forbidden=disabling
    )
    return PlatformUserStatusOut(id=uid, status=target, casdoor_synced=synced)


@router.post(
    "/users/{user_id}/disable",
    response_model=PlatformUserStatusOut,
    status_code=200,
    operation_id="disablePlatformUser",
    summary="停用用户",
)
async def disable_platform_user(
    user_id: UUID,
    claims: Annotated[TokenClaims, Depends(require_ops)],
    session: Annotated[AsyncSession, Depends(get_session)],
    casdoor_admin: Annotated[CasdoorAdminPort, Depends(get_casdoor_admin)],
) -> PlatformUserStatusOut:
    return await _change_status(
        user_id, target=UserStatus.DISABLED, claims=claims, session=session, casdoor_admin=casdoor_admin
    )


@router.post(
    "/users/{user_id}/enable",
    response_model=PlatformUserStatusOut,
    status_code=200,
    operation_id="enablePlatformUser",
    summary="启用用户",
)
async def enable_platform_user(
    user_id: UUID,
    claims: Annotated[TokenClaims, Depends(require_ops)],
    session: Annotated[AsyncSession, Depends(get_session)],
    casdoor_admin: Annotated[CasdoorAdminPort, Depends(get_casdoor_admin)],
) -> PlatformUserStatusOut:
    return await _change_status(
        user_id, target=UserStatus.ACTIVE, claims=claims, session=session, casdoor_admin=casdoor_admin
    )
