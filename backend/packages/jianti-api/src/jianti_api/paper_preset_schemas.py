"""组卷预设版本的请求/响应模型（阶段 14 D3）。

定义本体 ``PaperPresetDefinition`` 在 ``jianti_domains.papers.preset_definition``（严格形状，
镜像前端 ``PaperStyle`` 等），这里只包一层「哪一套、第几版、什么状态」。
"""

from __future__ import annotations

from datetime import datetime
from typing import Annotated, Self
from uuid import UUID

from pydantic import ConfigDict, Field, StringConstraints, model_validator

from jianti_adapters.db.enums import PaperPresetVersionStatus
from jianti_adapters.db.models.papers import PaperPresetVersion
from jianti_api.schemas import CamelModel
from jianti_domains.papers.preset_definition import PaperPresetDefinition

PresetNote = Annotated[str, StringConstraints(strip_whitespace=True, max_length=500)]


class PaperPresetVersionOut(CamelModel):
    """教师端可读的一个预设版本（已发布或已停用；草稿从不出现）。

    ``status = retired`` 的版本只用于解析旧试卷，不应出现在新建试卷的选择里。
    """

    key: str
    version: int
    status: PaperPresetVersionStatus
    definition: PaperPresetDefinition


class PaperPresetsOut(CamelModel):
    presets: list[PaperPresetVersionOut]


class PlatformPresetVersionOut(CamelModel):
    id: UUID
    key: str
    version: int
    status: PaperPresetVersionStatus
    definition: PaperPresetDefinition
    note: str | None
    created_by: UUID | None
    created_at: datetime
    updated_at: datetime


class PresetVersionCreateIn(CamelModel):
    model_config = ConfigDict(extra="forbid")

    definition: PaperPresetDefinition
    note: PresetNote | None = None


class PresetVersionPatchIn(CamelModel):
    """只改草稿：``definition``、``note`` 缺省 = 不动；``note`` 显式 ``null`` = 清空。"""

    model_config = ConfigDict(extra="forbid")

    definition: PaperPresetDefinition | None = None
    note: PresetNote | None = Field(default=None)

    @model_validator(mode="after")
    def _something_to_change(self) -> Self:
        if not self.model_fields_set & {"definition", "note"}:
            raise ValueError("至少要提供 definition 或 note")
        if "definition" in self.model_fields_set and self.definition is None:
            raise ValueError("definition 不能为 null")
        return self


def version_out(row: PaperPresetVersion) -> PaperPresetVersionOut:
    return PaperPresetVersionOut(
        key=row.key,
        version=row.version,
        status=row.status,
        definition=PaperPresetDefinition.from_stored(row.definition),
    )


def platform_version_out(row: PaperPresetVersion) -> PlatformPresetVersionOut:
    return PlatformPresetVersionOut(
        id=row.id,
        key=row.key,
        version=row.version,
        status=row.status,
        definition=PaperPresetDefinition.from_stored(row.definition),
        note=row.note,
        created_by=row.created_by,
        created_at=row.created_at,
        updated_at=row.updated_at,
    )
