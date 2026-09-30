"""标签目录端点的请求/响应模型（阶段 14 D2，运营与校管共用）。"""

from __future__ import annotations

from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from pydantic import Field

from jianti_adapters.admin.tag_catalog import CatalogEntry
from jianti_api.schemas import CamelModel
from jianti_domains.taxonomy import EducationStage


class TagCatalogItemOut(CamelModel):
    id: UUID
    subject: str
    stage: EducationStage
    name: str
    parent_id: UUID | None
    sort_order: int
    retired: bool
    retired_at: datetime | None
    #: 挂着这个名字的题目标签数；运营视角全平台，校管视角只算本校。
    usage_count: int
    #: 校管视角下的平台行：只读（不能改、不能删）。运营端恒为 false。
    read_only: bool
    scope: Literal["platform", "school"]


class TagCatalogListOut(CamelModel):
    """扁平列表，按 学科 / 学段 / 同级顺序 / 名称 排；前端按 ``parentId`` 拼树。"""

    items: list[TagCatalogItemOut]


class TagCatalogListParams(CamelModel):
    subject: str | None = None
    stage: EducationStage | None = None


class TagCatalogCreateIn(CamelModel):
    subject: str
    stage: EducationStage
    name: str
    parent_id: UUID | None = None
    sort_order: Annotated[int | None, Field(ge=0, le=100000)] = None


class TagCatalogPatchIn(CamelModel):
    """只处理请求里出现的字段；``parentId: null`` 表示挪到根，不传表示不动。"""

    name: str | None = None
    parent_id: UUID | None = None
    sort_order: Annotated[int | None, Field(ge=0, le=100000)] = None
    retired: bool | None = None


def entry_out(
    entry: CatalogEntry, *, read_only: bool, scope: Literal["platform", "school"]
) -> TagCatalogItemOut:
    row = entry.row
    return TagCatalogItemOut(
        id=row.id,
        subject=row.subject,
        stage=row.stage,  # type: ignore[arg-type]
        name=row.name,
        parent_id=row.parent_id,
        sort_order=row.sort_order,
        retired=row.retired_at is not None,
        retired_at=row.retired_at,
        usage_count=entry.usage_count,
        read_only=read_only,
        scope=scope,
    )
