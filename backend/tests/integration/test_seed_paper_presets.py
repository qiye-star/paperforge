"""``jianti-admin seed-paper-presets`` 与预设版本状态机（阶段 14 D3，E4）：真实 PostgreSQL。"""

from __future__ import annotations

import pytest
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.admin.seed_paper_presets import load_v1_presets, seed_paper_presets
from jianti_adapters.db.enums import PaperPresetVersionStatus
from jianti_adapters.db.models.papers import PaperPresetVersion
from jianti_adapters.papers.preset_repository import SqlPresetRepository
from jianti_core.errors import (
    PresetLastPublishedError,
    PresetVersionNotDraftError,
    PresetVersionNotPublishedError,
)
from jianti_core.types import PLATFORM_TENANT_ID


async def _rows(session: AsyncSession) -> list[PaperPresetVersion]:
    result = await session.execute(
        select(PaperPresetVersion)
        .where(PaperPresetVersion.tenant_id == PLATFORM_TENANT_ID)
        .order_by(PaperPresetVersion.key, PaperPresetVersion.version)
    )
    return list(result.scalars().all())


async def _empty(session: AsyncSession) -> None:
    await session.execute(
        delete(PaperPresetVersion).where(PaperPresetVersion.tenant_id == PLATFORM_TENANT_ID)
    )
    await session.flush()


async def test_seed_inserts_four_published_v1_and_is_idempotent(db_session: AsyncSession) -> None:
    await _empty(db_session)
    assert await seed_paper_presets(db_session) == 4
    rows = await _rows(db_session)
    assert [(r.key, r.version, r.status) for r in rows] == [
        ("classroom_quiz", 1, PaperPresetVersionStatus.PUBLISHED),
        ("daily_homework", 1, PaperPresetVersionStatus.PUBLISHED),
        ("gaokao_math", 1, PaperPresetVersionStatus.PUBLISHED),
        ("zhongkao_math", 1, PaperPresetVersionStatus.PUBLISHED),
    ]
    expected = {key: definition.to_stored() for key, definition in load_v1_presets()}
    assert {r.key: r.definition for r in rows} == expected

    assert await seed_paper_presets(db_session) == 0
    assert len(await _rows(db_session)) == 4


async def test_reseed_does_not_overwrite_operator_changes(db_session: AsyncSession) -> None:
    await _empty(db_session)
    await seed_paper_presets(db_session)
    repo = SqlPresetRepository(db_session)
    draft = await repo.create_draft(
        key="zhongkao_math", definition=dict(load_v1_presets())["zhongkao_math"], note=None, created_by=None
    )
    await repo.publish("zhongkao_math", draft.version)
    await repo.retire("zhongkao_math", 1)

    assert await seed_paper_presets(db_session) == 0
    v1 = await repo.get("zhongkao_math", 1)
    assert v1 is not None
    assert v1.status == PaperPresetVersionStatus.RETIRED


async def test_state_machine_and_latest_published(db_session: AsyncSession) -> None:
    await _empty(db_session)
    await seed_paper_presets(db_session)
    repo = SqlPresetRepository(db_session)
    definition = dict(load_v1_presets())["gaokao_math"]

    assert await repo.latest_published_version("gaokao_math") == 1
    v2 = await repo.create_draft(key="gaokao_math", definition=definition, note="n", created_by=None)
    assert v2.version == 2
    assert await repo.latest_published_version("gaokao_math") == 1  # 草稿不算
    assert await repo.version_usable("gaokao_math", 2) is False

    with pytest.raises(PresetVersionNotPublishedError):
        await repo.retire("gaokao_math", 2)
    await repo.publish("gaokao_math", 2)
    with pytest.raises(PresetVersionNotDraftError):
        await repo.publish("gaokao_math", 2)
    with pytest.raises(PresetVersionNotDraftError):
        await repo.update_draft("gaokao_math", 2, definition=None, note="x", note_given=True)
    assert await repo.latest_published_version("gaokao_math") == 2

    await repo.retire("gaokao_math", 1)
    with pytest.raises(PresetLastPublishedError):
        await repo.retire("gaokao_math", 2)
    assert await repo.version_usable("gaokao_math", 1) is True  # 已停用仍可解析旧试卷
    assert [r.version for r in await repo.list_resolvable() if r.key == "gaokao_math"] == [1, 2]


async def test_no_rows_falls_back_to_v1(db_session: AsyncSession) -> None:
    await _empty(db_session)
    repo = SqlPresetRepository(db_session)
    assert await repo.latest_published_version("classroom_quiz") == 1
    assert await repo.version_usable("classroom_quiz", 1) is True
    assert await repo.version_usable("classroom_quiz", 2) is False
