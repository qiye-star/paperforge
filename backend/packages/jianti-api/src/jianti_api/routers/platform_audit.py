"""``GET /platform/audit-logs``：全平台审计日志（阶段 14 B6）。"""

from __future__ import annotations

from datetime import datetime
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.audit.repository import SqlAuditRepository
from jianti_adapters.db.models.identity import Tenant, User
from jianti_api.audit_schemas import AuditLogItemOut, AuditLogsOut
from jianti_api.deps import get_session, require_ops
from jianti_api.pagination import PageParams, Pagination

router = APIRouter(prefix="/platform", tags=["platform"], dependencies=[Depends(require_ops)])
_repo = SqlAuditRepository()


class ListAuditLogsParams(PageParams):
    tenant_id: Annotated[str | None, Query()] = None
    action: Annotated[str | None, Query()] = None
    since: Annotated[datetime | None, Query()] = None
    until: Annotated[datetime | None, Query()] = None
    actor_user_id: Annotated[str | None, Query()] = None


@router.get(
    "/audit-logs",
    response_model=AuditLogsOut,
    status_code=200,
    operation_id="listPlatformAuditLogs",
    summary="全平台审计日志",
)
async def list_platform_audit_logs(
    session: Annotated[AsyncSession, Depends(get_session)],
    params: Annotated[ListAuditLogsParams, Query()],
) -> AuditLogsOut:
    """列出全平台审计日志，按创建时间新旧排序。平台运营专用。"""
    from jianti_core.time import now

    since = params.since
    until = params.until if params.until is not None else now()

    tenant_id = None
    if params.tenant_id:
        try:
            tenant_id = UUID(params.tenant_id)
        except ValueError:
            pass

    actor_user_id = None
    if params.actor_user_id:
        try:
            actor_user_id = UUID(params.actor_user_id)
        except ValueError:
            pass

    page = await _repo.list_logs(
        session,
        tenant_id=tenant_id,
        action=params.action,
        limit=params.page_size,
        offset=params.offset,
        since=since,
    )

    filtered_items = [item for item in page.items if item.created_at <= until]

    if actor_user_id is not None:
        filtered_items = [item for item in filtered_items if item.actor_user_id == actor_user_id]

    tenant_ids = {item.tenant_id for item in filtered_items}
    tenants = (await session.execute(select(Tenant).where(Tenant.id.in_(tenant_ids)))).scalars().all()
    tenant_map = {t.id: t for t in tenants}

    user_ids = {item.actor_user_id for item in filtered_items if item.actor_user_id is not None}
    users = {}
    if user_ids:
        users_rows = (await session.execute(select(User).where(User.id.in_(user_ids)))).scalars().all()
        users = {u.id: u for u in users_rows}

    items = [
        AuditLogItemOut(
            id=item.id,
            tenant_id=item.tenant_id,
            tenant_name=tenant_map[item.tenant_id].name if item.tenant_id in tenant_map else "",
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
