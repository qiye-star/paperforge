"""``jianti-admin seed-tag-catalog``（docs/rebuild/10d §四，决策 28）。

播种到平台租户、幂等、不删运营追加的行。
"""

from __future__ import annotations

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.admin.seed_tag_catalog import preset_catalog_rows, seed_tag_catalog
from jianti_adapters.db.models.bank import TagCatalog
from jianti_core.types import PLATFORM_TENANT_ID


async def _count(session: AsyncSession) -> int:
    return (
        await session.execute(select(func.count()).where(TagCatalog.tenant_id == PLATFORM_TENANT_ID))
    ).scalar_one()


async def test_seed_inserts_every_preset_once_and_keeps_operator_rows(db_session: AsyncSession) -> None:
    before = await _count(db_session)
    first = await seed_tag_catalog(db_session)
    assert first == len(preset_catalog_rows()) - before  # 已有的（别的测试或之前的播种）不重复插
    assert await _count(db_session) == len(preset_catalog_rows())

    db_session.add(TagCatalog(tenant_id=PLATFORM_TENANT_ID, subject="数学", stage="primary", name="运营追加"))
    await db_session.flush()
    assert await seed_tag_catalog(db_session) == 0
    assert await _count(db_session) == len(preset_catalog_rows()) + 1
