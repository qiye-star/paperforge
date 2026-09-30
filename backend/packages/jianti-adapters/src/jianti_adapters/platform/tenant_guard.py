"""worker 任务入口的租户停用短路（阶段 14 B1，docs/plan/14 风险登记册「停用租户后仍有在途 worker 任务」）。

只在**领取租约之前**检查：租户被停用或软删除时，任务入口直接返回、不领租约、不调用模型，
任务行原样留在队列里（启用/恢复后照常被调度）。**已经在跑的模型调用不会被中断**——那一次调用
的用量照常计量，下一个任务入口才会被挡住。

找不到行（文档/批改运行已被删除）时返回 ``True``：交给后面原有的「领不到租约」路径处理，
这里不制造第二种「不存在」语义。
"""

from __future__ import annotations

from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.enums import TenantStatus
from jianti_adapters.db.models.identity import Tenant
from jianti_adapters.db.models.ingestion import Document
from jianti_adapters.db.models.teaching import GradingRun


def _serving(status: TenantStatus, deleted: object) -> bool:
    return status is TenantStatus.ACTIVE and deleted is None


async def tenant_is_serving(session: AsyncSession, tenant_id: UUID) -> bool:
    row = (
        await session.execute(select(Tenant.status, Tenant.deleted_at).where(Tenant.id == tenant_id))
    ).first()
    return True if row is None else _serving(row.status, row.deleted_at)


async def document_tenant_is_serving(session: AsyncSession, document_id: UUID) -> bool:
    row = (
        await session.execute(
            select(Tenant.status, Tenant.deleted_at)
            .join(Document, Document.tenant_id == Tenant.id)
            .where(Document.id == document_id)
        )
    ).first()
    return True if row is None else _serving(row.status, row.deleted_at)


async def grading_run_tenant_is_serving(session: AsyncSession, run_id: UUID) -> bool:
    row = (
        await session.execute(
            select(Tenant.status, Tenant.deleted_at)
            .join(GradingRun, GradingRun.tenant_id == Tenant.id)
            .where(GradingRun.id == run_id)
        )
    ).first()
    return True if row is None else _serving(row.status, row.deleted_at)
