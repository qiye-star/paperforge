"""``jianti-admin seed-tag-catalog``——把系统预置标签播种到平台租户的 ``tag_catalog``。

docs/rebuild/10d §四，决策 28。

预置标签的权威定义在 ``jianti_domains.taxonomy``（与前端 ``education-taxonomy.ts`` 由
``tests/unit/test_taxonomy_parity.py`` 钉死一致）。识题后的标签分类调用直接用那份代码里的词表，
**不依赖**这张表；播种是给其它需要"平台公共标签目录"的消费方（题库筛选、变式生成的可用标签）一份
与代码同源的数据行——平台公共数据挂在 ``kind='platform'`` 的租户下（``docs/rebuild/04`` 决策 1）。

幂等：``ON CONFLICT (tenant_id, subject, stage, name) DO NOTHING``，重复运行只补缺的行，
从不删除——平台运营在库里追加的标签不会被一次重新播种抹掉。
"""

from __future__ import annotations

from uuid import uuid4

from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models.bank import TagCatalog
from jianti_core.time import now
from jianti_core.types import PLATFORM_TENANT_ID
from jianti_domains.taxonomy import EDUCATION_STAGES, SUBJECTS, preset_tags


def preset_catalog_rows() -> list[tuple[str, str, str]]:
    """(学科, 学段, 标签名) 全集——学科 × 学段 × 该组合的预置标签。"""
    return [
        (subject, stage, name)
        for subject in SUBJECTS
        for stage in EDUCATION_STAGES
        for name in preset_tags(subject, stage)
    ]


async def seed_tag_catalog(session: AsyncSession) -> int:
    """插入缺的行，返回本次新插入的行数。调用方负责提交事务。"""
    inserted = 0
    moment = now()
    for subject, stage, name in preset_catalog_rows():
        result = await session.execute(
            pg_insert(TagCatalog)
            .values(
                id=uuid4(),
                tenant_id=PLATFORM_TENANT_ID,
                subject=subject,
                stage=stage,
                name=name,
                created_at=moment,
            )
            .on_conflict_do_nothing(
                index_elements=[TagCatalog.tenant_id, TagCatalog.subject, TagCatalog.stage, TagCatalog.name]
            )
            .returning(TagCatalog.id)
        )
        if result.first() is not None:
            inserted += 1
    return inserted


__all__ = ["preset_catalog_rows", "seed_tag_catalog"]
