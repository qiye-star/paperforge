"""``/platform/paper-presets``：运营维护组卷预设的版本（阶段 14 D3，E4）。

版本只增不改：新建草稿（``version = max + 1``）→ 编辑草稿 → 发布；已发布版本不可改，只能停用
（停用它唯一的已发布版本 → 409 ``preset_last_published``）。改动只影响**新建**试卷——旧试卷按
自己记录的 ``settings.presetVersion`` 渲染。发布/停用写审计。
"""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.auth.claims import TokenClaims
from jianti_adapters.auth.sync import get_user_by_casdoor_id
from jianti_adapters.db.models.papers import PaperPresetVersion
from jianti_adapters.papers.preset_repository import SqlPresetRepository
from jianti_api.audit import audit
from jianti_api.deps import get_session, require_ops
from jianti_api.paper_preset_schemas import (
    PlatformPresetVersionOut,
    PresetVersionCreateIn,
    PresetVersionPatchIn,
    platform_version_out,
)
from jianti_core.errors import NotFoundError
from jianti_core.types import PLATFORM_TENANT_ID
from jianti_domains.audit import AuditAction
from jianti_domains.papers.presets import PaperPreset

router = APIRouter(prefix="/platform", tags=["platform"], dependencies=[Depends(require_ops)])

_KEYS = frozenset(member.value for member in PaperPreset)


def _known_key(key: str) -> str:
    if key not in _KEYS:
        raise NotFoundError()
    return key


async def _audit(
    session: AsyncSession, claims: TokenClaims, action: AuditAction, row: PaperPresetVersion
) -> None:
    await audit(
        session,
        claims,
        tenant_id=PLATFORM_TENANT_ID,
        action=action,
        target_type="paper_preset_version",
        target_id=row.id,
        detail={"key": row.key, "version": row.version},
    )


@router.get(
    "/paper-presets",
    response_model=list[PlatformPresetVersionOut],
    status_code=200,
    operation_id="listPlatformPaperPresets",
    summary="全部预设版本（含草稿与已停用），按 key、version 升序",
)
async def list_platform_paper_presets(
    session: Annotated[AsyncSession, Depends(get_session)],
) -> list[PlatformPresetVersionOut]:
    return [platform_version_out(row) for row in await SqlPresetRepository(session).list_all()]


@router.post(
    "/paper-presets/{key}/versions",
    response_model=PlatformPresetVersionOut,
    status_code=201,
    operation_id="createPlatformPaperPresetVersion",
    summary="为某套预设新建草稿版本（version = 当前最大 + 1）",
)
async def create_platform_paper_preset_version(
    key: str,
    payload: PresetVersionCreateIn,
    claims: Annotated[TokenClaims, Depends(require_ops)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> PlatformPresetVersionOut:
    """``definition`` 必须逐字段符合前端 ``PaperStyle`` 等形状：未知键、缺键、取值不对 → 422。"""
    user = await get_user_by_casdoor_id(session, claims.sub)
    row = await SqlPresetRepository(session).create_draft(
        key=_known_key(key),
        definition=payload.definition,
        note=payload.note,
        created_by=user.id if user is not None else None,
    )
    return platform_version_out(row)


@router.patch(
    "/paper-presets/{key}/versions/{version}",
    response_model=PlatformPresetVersionOut,
    status_code=200,
    operation_id="updatePlatformPaperPresetDraft",
    summary="编辑草稿版本的定义或备注（非草稿 → 409 preset_version_not_draft）",
)
async def update_platform_paper_preset_draft(
    key: str,
    version: int,
    payload: PresetVersionPatchIn,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> PlatformPresetVersionOut:
    row = await SqlPresetRepository(session).update_draft(
        _known_key(key),
        version,
        definition=payload.definition,
        note=payload.note,
        note_given="note" in payload.model_fields_set,
    )
    return platform_version_out(row)


@router.post(
    "/paper-presets/{key}/versions/{version}/publish",
    response_model=PlatformPresetVersionOut,
    status_code=200,
    operation_id="publishPlatformPaperPresetVersion",
    summary="发布草稿版本（此后新建试卷用最大的已发布版本）",
)
async def publish_platform_paper_preset_version(
    key: str,
    version: int,
    claims: Annotated[TokenClaims, Depends(require_ops)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> PlatformPresetVersionOut:
    row = await SqlPresetRepository(session).publish(_known_key(key), version)
    await _audit(session, claims, AuditAction.PRESET_PUBLISH, row)
    return platform_version_out(row)


@router.post(
    "/paper-presets/{key}/versions/{version}/retire",
    response_model=PlatformPresetVersionOut,
    status_code=200,
    operation_id="retirePlatformPaperPresetVersion",
    summary="停用已发布版本（不能停用一套预设唯一的已发布版本）",
)
async def retire_platform_paper_preset_version(
    key: str,
    version: int,
    claims: Annotated[TokenClaims, Depends(require_ops)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> PlatformPresetVersionOut:
    row = await SqlPresetRepository(session).retire(_known_key(key), version)
    await _audit(session, claims, AuditAction.PRESET_RETIRE, row)
    return platform_version_out(row)
