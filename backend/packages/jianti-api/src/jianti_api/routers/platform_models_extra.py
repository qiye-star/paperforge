"""运营端模型池补充端点（阶段 14 B3）：设默认、服务商模板、拉取模型列表。

与租户侧 ``/models/presets``、``/models/discover`` 复用同一套目录快照与发现函数；响应里永远
没有 API Key（表单 Key 只用于这一次请求，已存 Key 只在服务端解密后发往服务商）。
"""

from __future__ import annotations

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.auth.claims import TokenClaims
from jianti_adapters.db.models.billing import ModelProfile
from jianti_adapters.models.catalog import load_model_catalog, load_presets
from jianti_adapters.models.registry import resolved_profile_from_row
from jianti_api.audit import audit
from jianti_api.deps import get_session, model_discovery, require_ops
from jianti_api.platform_models_schemas import PlatformDiscoverIn
from jianti_api.routers.models import (
    DiscoverModelsOut,
    ModelPresetListOut,
    ModelProfileOut,
    _discover,
    _preset_out,
)
from jianti_api.routers.platform import _get_platform_row
from jianti_core.config import settings
from jianti_core.errors import ModelProfileDisabledError, ValidationError
from jianti_core.time import now
from jianti_core.types import PLATFORM_TENANT_ID
from jianti_domains.audit import AuditAction
from jianti_domains.billing.base_url import normalize_base_url
from jianti_domains.billing.catalog import find_preset, infer_preset, vision_model_count
from jianti_domains.billing.ports import ModelListingPort
from jianti_domains.model_calls import ModelProfileScope

router = APIRouter(prefix="/platform", tags=["platform"], dependencies=[Depends(require_ops)])


@router.put(
    "/model-profiles/{profile_id}/default",
    response_model=ModelProfileOut,
    status_code=200,
    operation_id="setPlatformDefaultModelProfile",
    summary="设为平台默认模型",
)
async def set_platform_default_model_profile(
    profile_id: UUID,
    session: Annotated[AsyncSession, Depends(get_session)],
    claims: Annotated[TokenClaims, Depends(require_ops)],
) -> ModelProfileOut:
    """同一事务里先清掉其他平台行的默认标记再置本行（部分唯一索引不允许瞬时两条为真）。

    只有启用的配置能当默认（停用的 → ``model_profile_disabled``）。
    """
    row = await _get_platform_row(session, profile_id)
    if not row.enabled:
        raise ModelProfileDisabledError()
    await session.execute(
        update(ModelProfile)
        .where(
            ModelProfile.tenant_id == PLATFORM_TENANT_ID,
            ModelProfile.scope == ModelProfileScope.PLATFORM,
            ModelProfile.is_default.is_(True),
            ModelProfile.id != profile_id,
        )
        .values(is_default=False)
    )
    row.is_default = True
    row.updated_at = now()
    await session.flush()
    await audit(
        session,
        claims,
        tenant_id=PLATFORM_TENANT_ID,
        action=AuditAction.MODEL_PROFILE_SET_DEFAULT,
        target_type="model_profile",
        target_id=row.id,
        detail={"displayName": row.display_name},
    )
    return ModelProfileOut.from_platform_row(row)


@router.get(
    "/models/presets",
    response_model=ModelPresetListOut,
    status_code=200,
    operation_id="listPlatformModelPresets",
    summary="服务商模板（运营）",
)
async def list_platform_model_presets() -> ModelPresetListOut:
    catalog = load_model_catalog()
    return ModelPresetListOut(
        items=[
            _preset_out(preset, vision_model_count(catalog.provider(preset.catalog_provider_id)))
            for preset in load_presets()
        ],
        usd_to_cny_rate=settings.model_catalog_usd_to_cny_rate,
        catalog_fetched_at=catalog.fetched_at,
    )


@router.post(
    "/models/discover",
    response_model=DiscoverModelsOut,
    status_code=200,
    operation_id="discoverPlatformModels",
    summary="拉取服务商模型列表（运营）",
)
async def discover_platform_models(
    payload: PlatformDiscoverIn,
    session: Annotated[AsyncSession, Depends(get_session)],
    lister: Annotated[ModelListingPort, Depends(model_discovery)],
) -> DiscoverModelsOut:
    presets = load_presets()
    if payload.profile_id is not None:
        row = await _get_platform_row(session, payload.profile_id)
        resolved = resolved_profile_from_row(row)
        return await _discover(
            lister,
            preset=infer_preset(row.base_url, presets),
            protocol=row.provider,
            base_url=row.base_url,
            api_key=resolved.api_key.get_secret_value(),
        )
    assert payload.base_url is not None and payload.provider is not None  # noqa: S101 - 校验器已保证
    base_url = normalize_base_url(payload.base_url)
    preset = find_preset(presets, payload.preset_id)
    if payload.preset_id is not None and preset is None:
        raise ValidationError("未知的服务商模板", presetId=payload.preset_id)
    return await _discover(
        lister, preset=preset, protocol=payload.provider, base_url=base_url, api_key=payload.api_key
    )
