"""``jianti-admin seed-paper-presets``——把前端冻结的 4 套组卷预设播种为 v1（阶段 14 D3，E4）。

数据源是 ``jianti_domains/papers/preset_v1.json``，由前端 ``@jianti/domain`` 的 ``PAPER_PRESETS``
生成（``pnpm --filter @jianti/domain dump:paper-presets``），前后端各有一条黄金测试钉住「JSON ==
TS 常量」，任何一边漂移 CI 即红。

幂等：``ON CONFLICT (tenant_id, key, version) DO NOTHING``——重复运行只补缺的行，从不覆盖、
从不删除（运营已对 v1 做过的状态变更不会被重新播种抹掉）。行挂在平台租户下、状态 ``published``。
"""

from __future__ import annotations

import json
from importlib import resources
from uuid import uuid4

from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.enums import PaperPresetVersionStatus
from jianti_adapters.db.models.papers import PaperPresetVersion
from jianti_core.time import now
from jianti_core.types import PLATFORM_TENANT_ID
from jianti_domains.papers.preset_definition import PaperPresetDefinition
from jianti_domains.papers.presets import PaperPreset


def load_v1_presets() -> list[tuple[str, PaperPresetDefinition]]:
    """读 ``preset_v1.json`` 并按严格形状校验；键必须恰好是 ``PaperPreset`` 枚举的全集。"""
    text = resources.files("jianti_domains.papers").joinpath("preset_v1.json").read_text(encoding="utf-8")
    raw = json.loads(text)
    presets: list[tuple[str, PaperPresetDefinition]] = []
    for item in raw["presets"]:
        body = {name: value for name, value in item.items() if name != "key"}
        presets.append((item["key"], PaperPresetDefinition.from_stored(body)))
    if {key for key, _ in presets} != {member.value for member in PaperPreset}:
        raise ValueError("preset_v1.json 的预设键与 PaperPreset 枚举不一致")
    return presets


async def seed_paper_presets(session: AsyncSession) -> int:
    """插入缺的 v1 行，返回本次新插入的行数。调用方负责提交事务。"""
    inserted = 0
    moment = now()
    for key, definition in load_v1_presets():
        result = await session.execute(
            pg_insert(PaperPresetVersion)
            .values(
                id=uuid4(),
                tenant_id=PLATFORM_TENANT_ID,
                key=key,
                version=1,
                definition=definition.to_stored(),
                status=PaperPresetVersionStatus.PUBLISHED,
                note="v1：12 阶段内置预设",
                created_at=moment,
                updated_at=moment,
            )
            .on_conflict_do_nothing(
                index_elements=[
                    PaperPresetVersion.tenant_id,
                    PaperPresetVersion.key,
                    PaperPresetVersion.version,
                ]
            )
            .returning(PaperPresetVersion.id)
        )
        if result.first() is not None:
            inserted += 1
    return inserted


__all__ = ["load_v1_presets", "seed_paper_presets"]
