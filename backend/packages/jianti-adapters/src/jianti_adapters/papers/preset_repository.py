"""``paper_preset_versions`` 的读写（阶段 14 D3，E4）：平台租户下的版式预设版本。

状态机：``draft`` → ``published`` → ``retired``。``draft`` 可编辑/发布；``published`` 可停用
（但一套预设不能停用它唯一的已发布版本）；``retired`` 不再供新建试卷选用，但**仍可被旧试卷解析**
（``list_resolvable`` 含 published + retired，草稿永不外泄给教师端）。

没有播种（``jianti-admin seed-paper-presets`` 未跑）或某个键没有行时，读取方一律回落内置 v1：
``latest_published_version`` 缺省返回 1，``version_usable`` 对 v1 恒真。
"""

from __future__ import annotations

from collections.abc import Sequence
from uuid import UUID

from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.enums import PaperPresetVersionStatus
from jianti_adapters.db.models.papers import PaperPresetVersion
from jianti_core.errors import (
    ConflictError,
    NotFoundError,
    PresetLastPublishedError,
    PresetVersionNotDraftError,
    PresetVersionNotPublishedError,
)
from jianti_core.types import PLATFORM_TENANT_ID
from jianti_domains.papers.preset_definition import PaperPresetDefinition
from jianti_domains.papers.settings import DEFAULT_PRESET_VERSION

_PLATFORM = PaperPresetVersion.tenant_id == PLATFORM_TENANT_ID


class SqlPresetRepository:
    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    # ── 读 ───────────────────────────────────────────────────────────

    async def list_all(self) -> Sequence[PaperPresetVersion]:
        result = await self._session.execute(
            select(PaperPresetVersion)
            .where(_PLATFORM)
            .order_by(PaperPresetVersion.key, PaperPresetVersion.version)
        )
        return result.scalars().all()

    async def list_resolvable(self) -> Sequence[PaperPresetVersion]:
        """教师端可读：已发布 + 已停用（旧试卷仍要按它渲染），不含草稿。"""
        result = await self._session.execute(
            select(PaperPresetVersion)
            .where(
                _PLATFORM,
                PaperPresetVersion.status.in_(
                    [PaperPresetVersionStatus.PUBLISHED, PaperPresetVersionStatus.RETIRED]
                ),
            )
            .order_by(PaperPresetVersion.key, PaperPresetVersion.version)
        )
        return result.scalars().all()

    async def get(self, key: str, version: int) -> PaperPresetVersion | None:
        result = await self._session.execute(
            select(PaperPresetVersion).where(
                _PLATFORM, PaperPresetVersion.key == key, PaperPresetVersion.version == version
            )
        )
        return result.scalar_one_or_none()

    async def latest_published_version(self, key: str) -> int:
        """新建试卷用的版本：该键最大的已发布版本；没有行（未播种）= 内置 v1。"""
        value = (
            await self._session.execute(
                select(func.max(PaperPresetVersion.version)).where(
                    _PLATFORM,
                    PaperPresetVersion.key == key,
                    PaperPresetVersion.status == PaperPresetVersionStatus.PUBLISHED,
                )
            )
        ).scalar_one()
        return DEFAULT_PRESET_VERSION if value is None else int(value)

    async def version_usable(self, key: str, version: int) -> bool:
        """试卷设置里记录的版本是否有效：v1 恒有效（内置回落），其余须是非草稿的已有版本。"""
        if version == DEFAULT_PRESET_VERSION:
            return True
        row = await self.get(key, version)
        return row is not None and row.status != PaperPresetVersionStatus.DRAFT

    # ── 写（运营） ───────────────────────────────────────────────────

    async def create_draft(
        self,
        *,
        key: str,
        definition: PaperPresetDefinition,
        note: str | None,
        created_by: UUID | None,
    ) -> PaperPresetVersion:
        current = (
            await self._session.execute(
                select(func.max(PaperPresetVersion.version)).where(_PLATFORM, PaperPresetVersion.key == key)
            )
        ).scalar_one()
        row = PaperPresetVersion(
            tenant_id=PLATFORM_TENANT_ID,
            key=key,
            version=(current or 0) + 1,
            definition=definition.to_stored(),
            status=PaperPresetVersionStatus.DRAFT,
            note=note,
            created_by=created_by,
        )
        try:
            async with self._session.begin_nested():
                self._session.add(row)
                await self._session.flush()
        except IntegrityError as exc:  # 并发创建同一个版本号
            raise ConflictError("版本号冲突，请重试") from exc
        return row

    async def _require(self, key: str, version: int) -> PaperPresetVersion:
        row = await self.get(key, version)
        if row is None:
            raise NotFoundError()
        return row

    async def update_draft(
        self,
        key: str,
        version: int,
        *,
        definition: PaperPresetDefinition | None,
        note: str | None,
        note_given: bool,
    ) -> PaperPresetVersion:
        row = await self._require(key, version)
        if row.status != PaperPresetVersionStatus.DRAFT:
            raise PresetVersionNotDraftError()
        if definition is not None:
            row.definition = definition.to_stored()
        if note_given:
            row.note = note
        await self._session.flush()
        return row

    async def publish(self, key: str, version: int) -> PaperPresetVersion:
        row = await self._require(key, version)
        if row.status != PaperPresetVersionStatus.DRAFT:
            raise PresetVersionNotDraftError()
        row.status = PaperPresetVersionStatus.PUBLISHED
        await self._session.flush()
        return row

    async def retire(self, key: str, version: int) -> PaperPresetVersion:
        row = await self._require(key, version)
        if row.status != PaperPresetVersionStatus.PUBLISHED:
            raise PresetVersionNotPublishedError()
        others = (
            await self._session.execute(
                select(func.count()).where(
                    _PLATFORM,
                    PaperPresetVersion.key == key,
                    PaperPresetVersion.status == PaperPresetVersionStatus.PUBLISHED,
                    PaperPresetVersion.version != version,
                )
            )
        ).scalar_one()
        if others == 0:
            raise PresetLastPublishedError()
        row.status = PaperPresetVersionStatus.RETIRED
        await self._session.flush()
        return row


__all__ = ["SqlPresetRepository"]
