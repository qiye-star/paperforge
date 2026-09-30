"""``audit_logs`` 的读写。只 flush，事务归调用方；只追加，无更新/删除。"""

from __future__ import annotations

from collections.abc import Mapping
from datetime import datetime
from typing import Any
from uuid import UUID

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.enums import UserPool
from jianti_adapters.db.models.identity import AuditLog
from jianti_domains.audit import AuditAction, AuditActorPool, AuditEvent, AuditPage, scrub_detail


def _to_event(row: AuditLog) -> AuditEvent:
    return AuditEvent(
        id=row.id,
        tenant_id=row.tenant_id,
        actor_user_id=row.actor_user_id,
        actor_pool=UserPool(row.actor_pool).value,
        action=row.action,
        target_type=row.target_type,
        target_id=row.target_id,
        detail=row.detail,
        created_at=row.created_at,
    )


class SqlAuditRepository:
    async def record(
        self,
        session: AsyncSession,
        *,
        tenant_id: UUID,
        actor_user_id: UUID | None,
        actor_pool: AuditActorPool,
        action: AuditAction | str,
        target_type: str,
        target_id: str | None,
        detail: Mapping[str, Any] | None = None,
    ) -> AuditEvent:
        row = AuditLog(
            tenant_id=tenant_id,
            actor_user_id=actor_user_id,
            actor_pool=UserPool(actor_pool),
            action=str(action),
            target_type=target_type,
            target_id=target_id,
            detail=scrub_detail(detail),
        )
        session.add(row)
        await session.flush()
        return _to_event(row)

    async def list_logs(
        self,
        session: AsyncSession,
        *,
        tenant_id: UUID | None,
        action: AuditAction | str | None = None,
        limit: int = 50,
        offset: int = 0,
        since: datetime | None = None,
    ) -> AuditPage:
        """``tenant_id=None`` 仅供运营（查全部）；校管调用方必须传自己的租户。新的在前。"""
        conditions = []
        if tenant_id is not None:
            conditions.append(AuditLog.tenant_id == tenant_id)
        if action is not None:
            conditions.append(AuditLog.action == str(action))
        if since is not None:
            conditions.append(AuditLog.created_at >= since)
        total = (
            await session.execute(select(func.count()).select_from(AuditLog).where(*conditions))
        ).scalar_one()
        rows = (
            (
                await session.execute(
                    select(AuditLog)
                    .where(*conditions)
                    .order_by(AuditLog.created_at.desc(), AuditLog.id.desc())
                    .limit(limit)
                    .offset(offset)
                )
            )
            .scalars()
            .all()
        )
        return AuditPage(items=[_to_event(r) for r in rows], total=int(total))
