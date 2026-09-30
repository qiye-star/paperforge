"""审计日志端点的请求/响应模型（阶段 14 B6）。"""

from __future__ import annotations

from datetime import datetime
from typing import Any
from uuid import UUID

from jianti_api.pagination import Page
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


class AuditLogsOut(CamelModel):
    """分页的审计日志列表。"""

    items: list[AuditLogItemOut]
    pagination: Page
