"""``GET /platform/audit-logs``：全平台审计日志（阶段 14 B6）。"""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.audit.repository import SqlAuditRepository
from jianti_api.audit_schemas import AuditLogItemOut, PlatformAuditLogListParams, audit_row_out
from jianti_api.deps import get_session, require_ops
from jianti_api.pagination import Page, Pagination

router = APIRouter(prefix="/platform", tags=["platform"], dependencies=[Depends(require_ops)])


@router.get(
    "/audit-logs",
    response_model=Page[AuditLogItemOut],
    status_code=200,
    operation_id="listPlatformAuditLogs",
    summary="全平台审计日志",
)
async def list_platform_audit_logs(
    params: Annotated[PlatformAuditLogListParams, Query()],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> Page[AuditLogItemOut]:
    """全平台审计日志，新的在前；所有筛选在 SQL 里，``total`` 为筛选后真实总数。"""
    rows, total = await SqlAuditRepository().list_logs_with_names(
        session,
        tenant_id=params.tenant_id,
        action=params.action,
        since=params.since,
        until=params.until,
        actor_user_id=params.actor_user_id,
        limit=params.page_size,
        offset=(params.page - 1) * params.page_size,
    )
    return Page[AuditLogItemOut](
        items=[audit_row_out(r) for r in rows], pagination=Pagination.build(params, total)
    )
