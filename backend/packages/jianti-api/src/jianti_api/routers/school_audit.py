"""``GET /school/audit-logs``：学校级审计日志（阶段 14 B6）。

学校管理员专用。教师访问 → 404（越权）。租户强制取自请求上下文。
"""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.audit.repository import SqlAuditRepository
from jianti_api.audit_schemas import AuditLogItemOut, SchoolAuditLogListParams, audit_row_out
from jianti_api.deps import get_session, require
from jianti_api.pagination import Page, Pagination
from jianti_core.errors import NotFoundError
from jianti_core.types import Role, TenantContext
from jianti_domains.identity.policy import Action

router = APIRouter(prefix="/school", tags=["school"])


@router.get(
    "/audit-logs",
    response_model=Page[AuditLogItemOut],
    status_code=200,
    operation_id="listSchoolAuditLogs",
    summary="本校审计日志",
)
async def list_school_audit_logs(
    ctx: Annotated[TenantContext, Depends(require(Action.USAGE_VIEW))],
    params: Annotated[SchoolAuditLogListParams, Query()],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> Page[AuditLogItemOut]:
    """本校审计日志，新的在前。仅学校管理员，其余角色 404。"""
    if ctx.role != Role.SCHOOL_ADMIN:
        raise NotFoundError()
    rows, total = await SqlAuditRepository().list_logs_with_names(
        session,
        tenant_id=ctx.tenant_id,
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
