"""10f 整卷内容查重（决策 41）的取数：从 ``pages.text_layer`` 算一份文档的逐页文字指纹。

入队端点（``jianti_api.routers.documents.queue_document_extraction``）与补算命令
（``jianti_adapters.admin.backfill_fingerprints``）共用这一处，判定规则在
``jianti_domains.ingestion.document_dedup``（纯函数）。
"""

from __future__ import annotations

from collections.abc import Mapping
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models.ingestion import Page
from jianti_domains.ingestion.document_dedup import page_fingerprint


async def load_page_fingerprints(
    session: AsyncSession, *, tenant_id: UUID, document_id: UUID, page_count: int
) -> list[str | None]:
    """按页码 1..``page_count`` 的逐页文字指纹；缺页或没有可比文字的页为 ``None``。

    ``text_layer`` 的线上格式是 ``{"text": "..."}``（``ingestion.service._flatten_text_layer`` 同一约定）。
    """
    rows = (
        await session.execute(
            select(Page.page_number, Page.text_layer).where(
                Page.tenant_id == tenant_id, Page.document_id == document_id
            )
        )
    ).all()
    fingerprints: list[str | None] = [None] * page_count
    for page_number, text_layer in rows:
        if not 1 <= page_number <= page_count or not isinstance(text_layer, Mapping):
            continue
        text = text_layer.get("text")
        fingerprints[page_number - 1] = page_fingerprint(text) if isinstance(text, str) else None
    return fingerprints
