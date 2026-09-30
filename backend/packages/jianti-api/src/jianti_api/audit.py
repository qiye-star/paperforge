"""路由里记审计的唯一入口：租户上下文调用方与运营（claims）调用方共用。

只 flush，不提交——审计与业务写入同一个事务，业务回滚则审计一并回滚。
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any
from uuid import UUID

from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.audit.repository import SqlAuditRepository
from jianti_adapters.auth.claims import TokenClaims
from jianti_adapters.auth.sync import get_user_by_casdoor_id
from jianti_core.types import TenantContext
from jianti_domains.audit import AuditAction, AuditActorPool, AuditEvent

_repository = SqlAuditRepository()


async def audit(
    session: AsyncSession,
    actor: TenantContext | TokenClaims,
    *,
    tenant_id: UUID,
    action: AuditAction,
    target_type: str,
    target_id: str | UUID | None = None,
    detail: Mapping[str, Any] | None = None,
) -> AuditEvent:
    """``tenant_id`` 必须显式给（被操作的租户；平台级动作传 PLATFORM_TENANT_ID）。"""
    actor_user_id: UUID | None
    pool: AuditActorPool
    if isinstance(actor, TokenClaims):
        pool = "ops"
        user = await get_user_by_casdoor_id(session, actor.sub)
        actor_user_id = user.id if user is not None else None
    else:
        pool = "biz"
        actor_user_id = actor.user_id
    return await _repository.record(
        session,
        tenant_id=tenant_id,
        actor_user_id=actor_user_id,
        actor_pool=pool,
        action=action,
        target_type=target_type,
        target_id=None if target_id is None else str(target_id),
        detail=detail,
    )
