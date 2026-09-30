"""审计日志端点的请求/响应模型（阶段 14 B6）。"""

from __future__ import annotations

from datetime import datetime
from typing import Any
from uuid import UUID

from jianti_adapters.audit.repository import AuditLogRow
from jianti_api.pagination import PageParams
from jianti_api.schemas import CamelModel


class AuditLogItemOut(CamelModel):
    """单条审计日志记录。"""

    id: UUID
    tenant_id: UUID
    tenant_name: str
    actor_user_id: UUID | None
    actor_display_name: str | None
    actor_pool: str
    action: str
    target_type: str
    target_id: str | None
    detail: dict[str, Any]
    created_at: datetime


class PlatformAuditLogListParams(PageParams):
    tenant_id: UUID | None = None
    action: str | None = None
    since: datetime | None = None
    until: datetime | None = None
    actor_user_id: UUID | None = None


class SchoolAuditLogListParams(PageParams):
    """学校端没有 ``tenantId``：租户永远取自当前请求上下文。"""

    action: str | None = None
    since: datetime | None = None
    until: datetime | None = None
    actor_user_id: UUID | None = None


def audit_row_out(row: AuditLogRow) -> AuditLogItemOut:
    e = row.event
    if e.id is None or e.created_at is None:  # 持久化过的行必有，仅为类型收窄
        raise ValueError("audit event is not persisted")
    return AuditLogItemOut(
        id=e.id,
        tenant_id=e.tenant_id,
        tenant_name=row.tenant_name or "",
        actor_user_id=e.actor_user_id,
        actor_display_name=row.actor_display_name,
        actor_pool=str(e.actor_pool),
        action=e.action,
        target_type=e.target_type,
        target_id=e.target_id,
        detail=dict(e.detail),
        created_at=e.created_at,
    )
