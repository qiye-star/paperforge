"""``jianti-admin backfill-fingerprints``：给 10f 之前入队的文档补 ``documents.page_fingerprints``。

整卷内容查重（``docs/rebuild/10f`` §三，决策 41）只拿**已存指纹**的文档做候选；指纹在第一次入队时写，
10f 之前入过队的文档没有，不补的话它们的副本入队时拦不住。只补已经入过队的文档（``extracting`` /
``reviewing`` / ``complete``）——``uploading`` 的会在它自己第一次入队时写。

``build_fingerprint_plan()`` 只读，``apply_fingerprint_plan()`` 写库——与 ``backfill_creator`` 同一个形状。
"""

from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.enums import DocumentStatus
from jianti_adapters.db.models.ingestion import Document
from jianti_adapters.ingestion.fingerprints import load_page_fingerprints

#: 与入队端点的候选集合一致：入过队的文档才会被拿来比对。
QUEUED_STATUSES = (DocumentStatus.EXTRACTING, DocumentStatus.REVIEWING, DocumentStatus.COMPLETE)


@dataclass(frozen=True, slots=True)
class FingerprintPlan:
    tenant_id: UUID
    document_ids: tuple[UUID, ...]


async def build_fingerprint_plan(session: AsyncSession, *, tenant_id: UUID) -> FingerprintPlan:
    ids = (
        await session.execute(
            select(Document.id)
            .where(
                Document.tenant_id == tenant_id,
                Document.status.in_(QUEUED_STATUSES),
                Document.page_fingerprints.is_(None),
            )
            .order_by(Document.created_at.asc(), Document.id.asc())
        )
    ).scalars()
    return FingerprintPlan(tenant_id=tenant_id, document_ids=tuple(ids))


async def apply_fingerprint_plan(session: AsyncSession, plan: FingerprintPlan) -> int:
    """逐份算好写入，返回实际写了几份（计划之后已经有指纹的跳过）。"""
    written = 0
    for document_id in plan.document_ids:
        document = await session.get(Document, document_id)
        if document is None or document.tenant_id != plan.tenant_id or document.page_fingerprints is not None:
            continue
        document.page_fingerprints = list(
            await load_page_fingerprints(
                session, tenant_id=plan.tenant_id, document_id=document.id, page_count=document.page_count
            )
        )
        written += 1
    await session.flush()
    return written
