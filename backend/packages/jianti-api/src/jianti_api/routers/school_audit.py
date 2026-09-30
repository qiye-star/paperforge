"""``GET /school/audit-logs``：学校级审计日志（阶段 14 B6）。

学校管理员专用。教师访问 → 404（越权）。
"""

from __future__ import annotations

from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Depends, Query
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.audit.repository import SqlAuditRepository
from jianti_adapters.db.models.identity import Tenant, User
from jianti_api.audit_schemas import AuditLogItemOut, AuditLogsOut
from jianti_api.deps import current_tenant, get_session, require
from jianti_api.pagination import PageParams, Pagination
from jianti_core.errors import NotFoundError
from jianti_core.time import now
from jianti_core.types import Role, TenantContext
from jianti_domains.identity.policy import Action

router = APIRouter(prefix="/school", tags=["school"])
_repo = SqlAuditRepository()


class ListSchoolAuditLogsParams(PageParams):
    action: Annotated[str | None, Query()] = None
    since: Annotated[datetime | None, Query()] = None
    until: Annotated[datetime | None, Query()] = None


@router.get(
    "/audit-logs",
    response_model=AuditLogsOut,
    status_code=200,
    operation_id="listSchoolAuditLogs",
    summary="本校审计日志",
)
async def list_school_audit_logs(
    ctx: Annotated[TenantContext, Depends(require(Action.USAGE_VIEW))],
    session: Annotated[AsyncSession, Depends(get_session)],
    params: Annotated[ListSchoolAuditLogsParams, Query()],
) -> AuditLogsOut:
    """列出本校审计日志，按创建时间新旧排序。学校管理员专用。"""
    if ctx.role != Role.SCHOOL_ADMIN:
        raise NotFoundError()

    since = params.since
    until = params.until if params.until is not None else now()

    page = await _repo.list_logs(
        session,
        tenant_id=ctx.tenant_id,
        action=params.action,
        limit=params.page_size,
        offset=params.offset,
        since=since,
    )

    filtered_items = [item for item in page.items if item.created_at <= until]

    tenant = (await session.execute(select(Tenant).where(Tenant.id == ctx.tenant_id))).scalar_one_or_none()
    tenant_name = tenant.name if tenant else ""

    user_ids = {item.actor_user_id for item in filtered_items if item.actor_user_id is not None}
    users = {}
    if user_ids:
        users_rows = (await session.execute(select(User).where(User.id.in_(user_ids)))).scalars().all()
        users = {u.id: u for u in users_rows}

    items = [
        AuditLogItemOut(
            id=item.id,
            tenant_id=item.tenant_id,
            tenant_name=tenant_name,
            actor_user_id=item.actor_user_id,
            actor_display_name=users[item.actor_user_id].display_name if item.actor_user_id and item.actor_user_id in users else None,
            actor_pool=item.actor_pool,
            action=item.action,
            target_type=item.target_type,
            target_id=item.target_id,
            detail=item.detail,
            created_at=item.created_at,
        )
        for item in filtered_items
    ]

    return AuditLogsOut(
        items=items,
        pagination=Pagination(
            page_index=params.page_index,
            page_size=params.page_size,
            total=len(filtered_items),
        ),
    )
