"""``/platform/tenants*``：租户生命周期（阶段 14 B1，docs/plan/14 R1/R2/R3/R7）。

列表、创建（含初始管理员邀请）、详情、改名、停用/启用、软删除/恢复。对 ``kind='platform'`` 的租户
一律 404。停用只翻转 ``status``，教师下一个请求在 ``current_tenant`` 处得到 ``tenant_disabled``
（A2），数据行原样保留；软删除 = 同时置 ``deleted_at`` 与 ``status='disabled'``，90 天内可恢复，
之后由 ``jianti-admin purge-tenants`` 真删。

创建租户在 Casdoor 管理凭据缺失时 503 且**什么都不写**：租户行与邀请行同处一个请求事务，
邀请服务在 Casdoor 调用失败时抛错，事务随之回滚。

路由挂在 router 级 ``require_ops``（业务池 token 一律 404）。
"""

from __future__ import annotations

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Response
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.auth.claims import TokenClaims
from jianti_adapters.auth.sync import get_user_by_casdoor_id
from jianti_adapters.db.enums import MembershipRole, TenantKind, TenantStatus
from jianti_adapters.identity.invitations import InvitationService
from jianti_adapters.platform import tenants_repository as repo
from jianti_api.audit import audit
from jianti_api.deps import current_claims, get_casdoor_admin, get_session, require_ops
from jianti_api.pagination import Page, Pagination, SortKey, parse_sort
from jianti_api.tenant_admin_schemas import (
    TenantAdminOut,
    TenantCreatedOut,
    TenantCreateIn,
    TenantInvitationOut,
    TenantListParams,
    TenantSoftDeleteIn,
    TenantUpdateIn,
)
from jianti_core.config import settings
from jianti_core.errors import TenantNameMismatchError
from jianti_domains.audit import AuditAction
from jianti_domains.identity.ports import CasdoorAdminPort

router = APIRouter(prefix="/platform", tags=["platform"], dependencies=[Depends(require_ops)])

_invitations = InvitationService()


def _out(row: repo.TenantRow) -> TenantAdminOut:
    return TenantAdminOut.model_validate(row)


@router.get(
    "/tenants",
    response_model=Page[TenantAdminOut],
    status_code=200,
    operation_id="listPlatformTenants",
    summary="租户列表",
)
async def list_platform_tenants(
    session: Annotated[AsyncSession, Depends(get_session)],
    params: Annotated[TenantListParams, Query()],
) -> Page[TenantAdminOut]:
    keys = parse_sort(
        params.sort, allowed=repo.SORT_FIELDS, default=(SortKey(field="createdAt", descending=True),)
    )
    rows, total = await repo.list_tenants(
        session,
        q=params.q.strip() if params.q else None,
        status=params.status,
        kind=TenantKind(params.kind) if params.kind else None,
        include_deleted=params.include_deleted,
        order_by=[(k.field, k.descending) for k in keys],
        offset=(params.page - 1) * params.page_size,
        limit=params.page_size,
    )
    return Page[TenantAdminOut](items=[_out(r) for r in rows], pagination=Pagination.build(params, total))


@router.post(
    "/tenants",
    response_model=TenantCreatedOut,
    status_code=201,
    operation_id="createPlatformTenant",
    summary="创建租户并邀请初始管理员",
)
async def create_platform_tenant(
    payload: TenantCreateIn,
    claims: Annotated[TokenClaims, Depends(current_claims)],
    session: Annotated[AsyncSession, Depends(get_session)],
    casdoor: Annotated[CasdoorAdminPort, Depends(get_casdoor_admin)],
    response: Response,
) -> TenantCreatedOut:
    # 回执里可能带初始管理员的一次性初始密码（终审 I5，与名册导入同口径）：不许任何一层缓存。
    response.headers["Cache-Control"] = "no-store"
    operator = await get_user_by_casdoor_id(session, claims.sub)
    tenant = await repo.create_tenant(
        session,
        kind=TenantKind(payload.kind),
        name=payload.name,
        casdoor_org=settings.casdoor_org_biz,
    )
    created = await _invitations.create(
        session,
        casdoor,
        tenant_id=tenant.id,
        email=payload.admin_email,
        role=MembershipRole.SCHOOL_ADMIN,
        invited_by=operator.id if operator is not None else None,
        organization=settings.casdoor_org_biz,
    )
    invitation = created.invitation
    await audit(
        session,
        claims,
        tenant_id=tenant.id,
        action=AuditAction.TENANT_CREATE,
        target_type="tenant",
        target_id=tenant.id,
        detail={"name": tenant.name, "kind": payload.kind},
    )
    await audit(
        session,
        claims,
        tenant_id=tenant.id,
        action=AuditAction.TENANT_ADMIN_INVITE,
        target_type="invitation",
        target_id=invitation.id,
        detail={"email": invitation.email, "role": invitation.role.value},
    )
    return TenantCreatedOut(
        tenant=_out(await repo.get_tenant_row(session, tenant.id)),
        invitation=TenantInvitationOut(
            id=invitation.id,
            email=invitation.email,
            role=invitation.role.value,
            status=invitation.status.value,
            expires_at=invitation.expires_at,
        ),
        initial_password=created.initial_password,
    )


@router.get(
    "/tenants/{tenant_id}",
    response_model=TenantAdminOut,
    status_code=200,
    operation_id="getPlatformTenant",
    summary="租户详情",
)
async def get_platform_tenant(
    tenant_id: UUID, session: Annotated[AsyncSession, Depends(get_session)]
) -> TenantAdminOut:
    return _out(await repo.get_tenant_row(session, tenant_id))


@router.patch(
    "/tenants/{tenant_id}",
    response_model=TenantAdminOut,
    status_code=200,
    operation_id="updatePlatformTenant",
    summary="修改租户名称与学校 / 个人模式",
)
async def update_platform_tenant(
    tenant_id: UUID,
    payload: TenantUpdateIn,
    claims: Annotated[TokenClaims, Depends(current_claims)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> TenantAdminOut:
    tenant = await repo.get_managed_tenant(session, tenant_id)
    detail: dict[str, str] = {}
    if payload.name is not None and payload.name != tenant.name:
        detail["from"], detail["to"] = tenant.name, payload.name
        repo.rename(tenant, payload.name)
        await session.flush()
    if payload.kind is not None:
        previous_kind = tenant.kind.value
        if await repo.set_kind(session, tenant, TenantKind(payload.kind)):
            detail["kindFrom"], detail["kindTo"] = previous_kind, payload.kind
    if detail:
        await audit(
            session,
            claims,
            tenant_id=tenant.id,
            action=AuditAction.TENANT_UPDATE,
            target_type="tenant",
            target_id=tenant.id,
            detail=detail,
        )
    return _out(await repo.get_tenant_row(session, tenant_id))


async def _change_status(
    tenant_id: UUID, claims: TokenClaims, session: AsyncSession, *, disable: bool
) -> TenantAdminOut:
    tenant = await repo.get_managed_tenant(session, tenant_id)
    changed = repo.set_status(tenant, TenantStatus.DISABLED if disable else TenantStatus.ACTIVE)
    await session.flush()
    if changed:
        await audit(
            session,
            claims,
            tenant_id=tenant.id,
            action=AuditAction.TENANT_DISABLE if disable else AuditAction.TENANT_ENABLE,
            target_type="tenant",
            target_id=tenant.id,
        )
    return _out(await repo.get_tenant_row(session, tenant_id))


@router.post(
    "/tenants/{tenant_id}/disable",
    response_model=TenantAdminOut,
    status_code=200,
    operation_id="disablePlatformTenant",
    summary="停用租户",
)
async def disable_platform_tenant(
    tenant_id: UUID,
    claims: Annotated[TokenClaims, Depends(current_claims)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> TenantAdminOut:
    return await _change_status(tenant_id, claims, session, disable=True)


@router.post(
    "/tenants/{tenant_id}/enable",
    response_model=TenantAdminOut,
    status_code=200,
    operation_id="enablePlatformTenant",
    summary="启用租户",
)
async def enable_platform_tenant(
    tenant_id: UUID,
    claims: Annotated[TokenClaims, Depends(current_claims)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> TenantAdminOut:
    return await _change_status(tenant_id, claims, session, disable=False)


@router.post(
    "/tenants/{tenant_id}/soft-delete",
    response_model=TenantAdminOut,
    status_code=200,
    operation_id="softDeletePlatformTenant",
    summary="软删除租户（需输入租户名称确认）",
)
async def soft_delete_platform_tenant(
    tenant_id: UUID,
    payload: TenantSoftDeleteIn,
    claims: Annotated[TokenClaims, Depends(current_claims)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> TenantAdminOut:
    tenant = await repo.get_managed_tenant(session, tenant_id)
    if payload.confirm_name != tenant.name:
        raise TenantNameMismatchError()
    repo.soft_delete(tenant)
    await session.flush()
    await audit(
        session,
        claims,
        tenant_id=tenant.id,
        action=AuditAction.TENANT_SOFT_DELETE,
        target_type="tenant",
        target_id=tenant.id,
        detail={"name": tenant.name},
    )
    return _out(await repo.get_tenant_row(session, tenant_id))


@router.post(
    "/tenants/{tenant_id}/restore",
    response_model=TenantAdminOut,
    status_code=200,
    operation_id="restorePlatformTenant",
    summary="恢复软删除的租户（90 天内）",
)
async def restore_platform_tenant(
    tenant_id: UUID,
    claims: Annotated[TokenClaims, Depends(current_claims)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> TenantAdminOut:
    tenant = await repo.get_managed_tenant(session, tenant_id)
    repo.restore(tenant)
    await session.flush()
    await audit(
        session,
        claims,
        tenant_id=tenant.id,
        action=AuditAction.TENANT_RESTORE,
        target_type="tenant",
        target_id=tenant.id,
    )
    return _out(await repo.get_tenant_row(session, tenant_id))
