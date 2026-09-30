"""``/models``：租户域的模型连接配置——列表/创建/设默认/改/删/连接测试。

**字面量路径 ``/models/default`` 必须声明在 ``/models/{profile_id}`` 之前**（同
``jianti-api/CLAUDE.md`` 的硬规则）。**API Key 只出 ``apiKeyMask``，密文与 IV 永不进
任何 response model**。
"""

from __future__ import annotations

from datetime import datetime
from decimal import Decimal
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends
from pydantic import ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.enums import ModelTestStatus
from jianti_adapters.db.models.billing import ModelProfile, TenantSettings
from jianti_adapters.models.catalog import load_model_catalog, load_presets
from jianti_adapters.models.config import load_model_gateway_config
from jianti_adapters.models.probe import ConnectionTestResult, run_connection_test
from jianti_adapters.models.registry import (
    resolve_profile,
    resolved_profile_from_row,
    tenant_default_profile_id,
    visible_profiles,
)
from jianti_adapters.models.secret_box import encrypt_secret
from jianti_adapters.models.ssrf import assert_public_host
from jianti_api.deps import get_session, model, model_discovery, require
from jianti_api.schemas import CamelModel
from jianti_core.config import settings
from jianti_core.errors import (
    DuplicateNameError,
    InvalidModelBaseUrlError,
    ModelNotConfiguredError,
    NotFoundError,
    ValidationError,
)
from jianti_core.time import now
from jianti_core.types import TenantContext
from jianti_domains.billing.access import (
    ProfileOwnership,
    allowed_scopes_for_create,
    can_be_tenant_default,
    can_manage_profile,
    can_set_tenant_default,
    can_view_profile,
)
from jianti_domains.billing.base_url import normalize_base_url
from jianti_domains.billing.catalog import (
    DiscoveredModel,
    DiscoveryResult,
    ModelPreset,
    build_discovery,
    default_list_strategy,
    find_preset,
    infer_preset,
    vision_model_count,
)
from jianti_domains.billing.ports import ListingTarget, ModelListingPort
from jianti_domains.billing.profiles import mask_secret
from jianti_domains.identity.policy import Action
from jianti_domains.model_calls import ModelProfileScope, ModelProtocol
from jianti_domains.ports import ModelPort

router = APIRouter(prefix="/models", tags=["models"])

#: 创建/修改时只接受这两个 scope——platform 走 /platform/model-profiles（运营专用）。
_CreatableScope = Literal["tenant", "personal"]

_PRICE_FIELDS = (
    "input_price_per_million",
    "output_price_per_million",
    "cached_input_price_per_million",
    "cached_output_price_per_million",
)


class ModelProfileOut(CamelModel):
    id: UUID
    display_name: str
    provider: ModelProtocol
    scope: ModelProfileScope
    base_url: str
    model: str
    #: 永远是掩码；密文/IV 不出现在任何 response model 里。
    api_key_mask: str | None
    is_multimodal: bool
    enabled: bool
    #: 平台默认模型标记（仅 platform scope 可能为真，阶段 14 B3）。
    is_default: bool
    timeout_ms: int
    #: Numeric 列——标 float 不标 Decimal，否则 Pydantic 把它序列化成字符串
    #: （TS 类型退化成 number | string，见 routers/questions.py 的同款注脚）。
    input_price_per_million: float | None
    output_price_per_million: float | None
    cached_input_price_per_million: float | None
    cached_output_price_per_million: float | None
    last_test_status: str | None
    last_test_message: str | None
    last_tested_at: datetime | None
    created_by: UUID | None
    #: 服务端算好的细粒度权限结论——前端不重算 can_manage_profile()。
    can_manage: bool
    #: 按 Base URL 反推出的服务商模板（卡片上显示图标用）；不落库，自定义地址为 null。
    preset_id: str | None
    created_at: datetime
    updated_at: datetime

    @classmethod
    def from_row(cls, row: ModelProfile, *, ctx: TenantContext) -> ModelProfileOut:
        ownership = ProfileOwnership(tenant_id=row.tenant_id, scope=row.scope, created_by=row.created_by)
        return cls._build(row, can_manage=can_manage_profile(ctx, ownership))

    @classmethod
    def from_platform_row(cls, row: ModelProfile) -> ModelProfileOut:
        """``/platform/model-profiles`` 专用——运营请求没有业务池的 ``TenantContext``,

        且 ``can_manage_profile()`` 对 platform scope 恒返回 False（那是给业务池
        角色判断的规则）。能走到这个路由就是运营，恒为 True。
        """
        return cls._build(row, can_manage=True)

    @classmethod
    def _build(cls, row: ModelProfile, *, can_manage: bool) -> ModelProfileOut:
        return cls(
            id=row.id,
            display_name=row.display_name,
            provider=row.provider,
            scope=row.scope,
            base_url=row.base_url,
            model=row.model,
            api_key_mask=row.api_key_mask,
            is_multimodal=row.is_multimodal,
            enabled=row.enabled,
            is_default=row.is_default,
            timeout_ms=row.timeout_ms,
            input_price_per_million=row.input_price_per_million,
            output_price_per_million=row.output_price_per_million,
            cached_input_price_per_million=row.cached_input_price_per_million,
            cached_output_price_per_million=row.cached_output_price_per_million,
            last_test_status=row.last_test_status.value if row.last_test_status else None,
            last_test_message=row.last_test_message,
            last_tested_at=row.last_tested_at,
            created_by=row.created_by,
            can_manage=can_manage,
            preset_id=_preset_id_for(row.base_url),
            created_at=row.created_at,
            updated_at=row.updated_at,
        )


class ModelProfileListOut(CamelModel):
    items: list[ModelProfileOut]
    #: 与 items 一起回——不用 Page[...]：这是不分页的小集合，且这个字段塞不进
    #: 统一分页信封（见 docs/rebuild/07 §6.1）。
    default_profile_id: UUID | None


class ModelProfileIn(CamelModel):
    model_config = ConfigDict(extra="forbid")
    display_name: str = Field(min_length=1, max_length=200)
    provider: ModelProtocol
    scope: _CreatableScope
    base_url: str = Field(min_length=1)
    model: str = Field(min_length=1, max_length=200)
    api_key: str = Field(min_length=1)
    is_multimodal: bool = True
    timeout_ms: int = Field(90_000, ge=1_000, le=600_000)
    input_price_per_million: float | None = None
    output_price_per_million: float | None = None
    cached_input_price_per_million: float | None = None
    cached_output_price_per_million: float | None = None


class ModelProfileUpdateIn(CamelModel):
    """PATCH——全部字段可选，不传即不改。``api_key`` 传了才重新加密覆盖，不传保留原样

    （不支持把 API Key 清空成"无"——那样这条配置直接不可用，没有意义）。

    四个价格字段例外：**显式传 ``null`` 表示清空**（docs/rebuild/10c §2.5），不传才是不改——
    否则教师没法撤掉一个预填错的参考价。
    """

    model_config = ConfigDict(extra="forbid")
    display_name: str | None = Field(None, min_length=1, max_length=200)
    provider: ModelProtocol | None = None
    base_url: str | None = Field(None, min_length=1)
    model: str | None = Field(None, min_length=1, max_length=200)
    api_key: str | None = Field(None, min_length=1)
    is_multimodal: bool | None = None
    enabled: bool | None = None
    timeout_ms: int | None = Field(None, ge=1_000, le=600_000)
    input_price_per_million: float | None = None
    output_price_per_million: float | None = None
    cached_input_price_per_million: float | None = None
    cached_output_price_per_million: float | None = None


class SetDefaultModelProfileRequest(CamelModel):
    model_config = ConfigDict(extra="forbid")
    profile_id: UUID | None


class DefaultModelProfileOut(CamelModel):
    profile_id: UUID | None


class ModelTestResultOut(CamelModel):
    ok: bool
    message: str


class ModelPresetOut(CamelModel):
    id: str
    name: str
    protocol: ModelProtocol
    base_url: str
    list_strategy: Literal["openai", "anthropic", "ollama", "none"]
    catalog_provider_id: str | None
    logo: str | None
    region: Literal["cn", "global", "local"]
    docs_url: str | None
    api_key_url: str | None
    note: str | None
    requires_api_key: bool
    #: 目录里这个服务商支持看图的模型数（模板卡片上的角标）。
    vision_model_count: int


class ModelPresetListOut(CamelModel):
    items: list[ModelPresetOut]
    usd_to_cny_rate: float
    catalog_fetched_at: str | None


class DiscoverModelsRequest(CamelModel):
    """``api_key`` 只用于这一次请求，不落库、不进日志（docs/rebuild/10c §2.2）。"""

    model_config = ConfigDict(extra="forbid")
    preset_id: str | None = Field(None, max_length=64)
    provider: ModelProtocol
    base_url: str = Field(min_length=1)
    api_key: str | None = Field(None, min_length=1, max_length=1000)


DiscoveryWarningCode = Literal[
    "list_auth_failed",
    "list_not_supported",
    "list_rate_limited",
    "list_provider_error",
    "list_rejected",
    "list_network_error",
    "list_timeout",
    "list_invalid_response",
    "list_too_large",
    "list_redirected",
    "list_empty",
    "list_not_supported_by_preset",
]


class DiscoveredModelOut(CamelModel):
    id: str
    display_name: str | None
    #: null = 目录里也查不到，由教师自己判断。
    vision: bool | None
    reasoning: bool | None
    context_window: int | None
    max_output: int | None
    #: 人民币每百万 token 的参考价（目录美元价 × 汇率）。
    input_price_cny: float | None
    output_price_cny: float | None
    cached_input_price_cny: float | None
    cached_output_price_cny: float | None
    source: Literal["live", "catalog"]
    catalog_matched: bool

    @classmethod
    def from_domain(cls, model: DiscoveredModel) -> DiscoveredModelOut:
        return cls(
            id=model.id,
            display_name=model.display_name,
            vision=model.vision,
            reasoning=model.reasoning,
            context_window=model.context_window,
            max_output=model.max_output,
            input_price_cny=_float(model.input_price_cny),
            output_price_cny=_float(model.output_price_cny),
            cached_input_price_cny=_float(model.cached_input_price_cny),
            cached_output_price_cny=_float(model.cached_output_price_cny),
            source=model.source,
            catalog_matched=model.catalog_matched,
        )


class DiscoverModelsOut(CamelModel):
    #: true = 服务商实时列表拉到了；false = 回退为目录建议模型，原因见 ``warning_code``。
    listed: bool
    warning_code: DiscoveryWarningCode | None
    items: list[DiscoveredModelOut]
    usd_to_cny_rate: float
    catalog_fetched_at: str | None


def _float(value: Decimal | None) -> float | None:
    return float(value) if value is not None else None


def _preset_id_for(base_url: str) -> str | None:
    preset = infer_preset(base_url, load_presets())
    return preset.id if preset else None


async def _ensure_tenant_settings(session: AsyncSession, tenant_id: UUID) -> TenantSettings:
    """移植旧实现 ``ensureOwnerModelSettings``——行不存在就先建一条，upsert 语义。"""
    row = await session.get(TenantSettings, tenant_id)
    if row is None:
        row = TenantSettings(tenant_id=tenant_id)
        session.add(row)
        await session.flush()
    return row


def _ownership(row: ModelProfile) -> ProfileOwnership:
    return ProfileOwnership(tenant_id=row.tenant_id, scope=row.scope, created_by=row.created_by)


async def _get_visible_row(session: AsyncSession, ctx: TenantContext, profile_id: UUID) -> ModelProfile:
    """跨租户/不在可见集合里/别人的个人配置——一律 404（不泄露"这条配置是否存在"，全系统规则）。"""
    rows = await visible_profiles(session, ctx.tenant_id)
    row = next((r for r in rows if r.id == profile_id), None)
    if row is None or not can_view_profile(ctx, _ownership(row)):
        raise NotFoundError()
    return row


async def _assert_display_name_available(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    created_by: UUID | None,
    display_name: str,
    exclude_id: UUID | None = None,
) -> None:
    """与迁移 0004 的两条部分唯一索引同口径的预检（原来撞索引直接 500）。并发下仍可能漏过，

    所以写入处还要再兜一次 ``IntegrityError``。
    """
    stmt = select(ModelProfile.id).where(
        ModelProfile.tenant_id == tenant_id,
        ModelProfile.display_name == display_name,
        ModelProfile.created_by.is_(None) if created_by is None else ModelProfile.created_by == created_by,
    )
    if exclude_id is not None:
        stmt = stmt.where(ModelProfile.id != exclude_id)
    if (await session.execute(stmt.limit(1))).first() is not None:
        raise DuplicateNameError("已有同名的模型配置，换一个名称", displayName=display_name)


async def _flush_or_duplicate(session: AsyncSession, row: ModelProfile, *, add: bool) -> None:
    nested = await session.begin_nested()
    try:
        if add:
            session.add(row)
        await session.flush()
    except IntegrityError as exc:
        await nested.rollback()
        raise DuplicateNameError("已有同名的模型配置，换一个名称", displayName=row.display_name) from exc


async def _effective_tenant_default(
    session: AsyncSession, ctx: TenantContext, rows: list[ModelProfile]
) -> UUID | None:
    """存量数据里全校默认可能指向个人配置（10c 之前教师能随意设）——对外一律视为未设置。"""
    default_id = await tenant_default_profile_id(session, ctx.tenant_id)
    row = next((r for r in rows if r.id == default_id), None)
    if row is None or not can_be_tenant_default(_ownership(row)):
        return None
    return default_id


@router.get("", response_model=ModelProfileListOut, operation_id="listModelProfiles", summary="模型配置列表")
async def list_model_profiles(
    ctx: Annotated[TenantContext, Depends(require(Action.MODEL_KEY_CONFIGURE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> ModelProfileListOut:
    rows = await visible_profiles(session, ctx.tenant_id)
    visible = [row for row in rows if can_view_profile(ctx, _ownership(row))]
    default_id = await _effective_tenant_default(session, ctx, rows)
    return ModelProfileListOut(
        items=[ModelProfileOut.from_row(row, ctx=ctx) for row in visible],
        default_profile_id=default_id,
    )


@router.post(
    "",
    response_model=ModelProfileOut,
    status_code=201,
    operation_id="createModelProfile",
    summary="新增模型配置",
)
async def create_model_profile(
    payload: ModelProfileIn,
    ctx: Annotated[TenantContext, Depends(require(Action.MODEL_KEY_CONFIGURE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> ModelProfileOut:
    scope = ModelProfileScope(payload.scope)
    if scope not in allowed_scopes_for_create(ctx.role):
        raise ValidationError("当前角色不能创建该 scope 的模型配置", scope=payload.scope)

    base_url = normalize_base_url(payload.base_url)
    _assert_base_url_safe_for_scope(base_url, scope=scope)

    created_by = ctx.user_id if scope is ModelProfileScope.PERSONAL else None
    await _assert_display_name_available(
        session, tenant_id=ctx.tenant_id, created_by=created_by, display_name=payload.display_name
    )

    config = load_model_gateway_config()
    ciphertext, iv = encrypt_secret(payload.api_key, config)

    row = ModelProfile(
        tenant_id=ctx.tenant_id,
        display_name=payload.display_name,
        provider=payload.provider,
        scope=scope,
        base_url=base_url,
        model=payload.model,
        api_key_ciphertext=ciphertext,
        api_key_iv=iv,
        api_key_mask=mask_secret(payload.api_key),
        is_multimodal=payload.is_multimodal,
        timeout_ms=payload.timeout_ms,
        input_price_per_million=payload.input_price_per_million,
        output_price_per_million=payload.output_price_per_million,
        cached_input_price_per_million=payload.cached_input_price_per_million,
        cached_output_price_per_million=payload.cached_output_price_per_million,
        # 与迁移 0004 的两条部分唯一索引对应：personal scope 才写 created_by，
        # tenant/platform scope 留空——校名唯一性是"全校"范围，不是"某个创建者"范围。
        created_by=created_by,
    )
    await _flush_or_duplicate(session, row, add=True)
    return ModelProfileOut.from_row(row, ctx=ctx)


@router.get(
    "/presets",
    response_model=ModelPresetListOut,
    operation_id="listModelPresets",
    summary="服务商模板",
)
async def list_model_presets(
    ctx: Annotated[TenantContext, Depends(require(Action.MODEL_KEY_CONFIGURE))],
) -> ModelPresetListOut:
    """模板与 models.dev 快照都随代码发布（docs/rebuild/10c §一），不查库、不外连。"""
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
    "/discover",
    response_model=DiscoverModelsOut,
    operation_id="discoverModels",
    summary="用填写的 Key 拉取服务商模型列表",
)
async def discover_models(
    payload: DiscoverModelsRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.MODEL_KEY_CONFIGURE))],
    lister: Annotated[ModelListingPort, Depends(model_discovery)],
) -> DiscoverModelsOut:
    """上游失败（Key 无效、超时……）不报错，回退目录建议模型并给 ``warningCode``；只有输入本身

    有问题（格式、非 HTTPS、内网地址、未知模板）才返回 422。Key 不落库、不进日志、不计量。
    """
    base_url = normalize_base_url(payload.base_url)
    presets = load_presets()
    preset = find_preset(presets, payload.preset_id)
    if payload.preset_id is not None and preset is None:
        raise ValidationError("未知的服务商模板", presetId=payload.preset_id)
    return await _discover(
        lister, preset=preset, protocol=payload.provider, base_url=base_url, api_key=payload.api_key
    )


@router.put(
    "/default",
    response_model=DefaultModelProfileOut,
    operation_id="setDefaultModelProfile",
    summary="设置本租户默认模型",
)
async def set_default_model_profile(
    payload: SetDefaultModelProfileRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.MODEL_KEY_CONFIGURE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> DefaultModelProfileOut:
    """全校生效的设置，只有学校管理员能改（docs/rebuild/10c §2.4）；教师按全系统「越权走 404」。"""
    if not can_set_tenant_default(ctx):
        raise NotFoundError()
    if payload.profile_id is not None:
        # 必须在本租户可见集合里——不能把默认指向一条跨租户或看不到的 personal 配置。
        row = await _get_visible_row(session, ctx, payload.profile_id)
        if not can_be_tenant_default(_ownership(row)):
            raise ValidationError("全校默认模型只能是本校共享或平台提供的配置", scope=row.scope.value)
    settings_row = await _ensure_tenant_settings(session, ctx.tenant_id)
    settings_row.selected_model_profile_id = payload.profile_id
    settings_row.updated_at = now()
    return DefaultModelProfileOut(profile_id=payload.profile_id)


@router.patch(
    "/{profile_id}", response_model=ModelProfileOut, operation_id="updateModelProfile", summary="修改模型配置"
)
async def update_model_profile(
    profile_id: UUID,
    payload: ModelProfileUpdateIn,
    ctx: Annotated[TenantContext, Depends(require(Action.MODEL_KEY_CONFIGURE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> ModelProfileOut:
    row = await _get_visible_row(session, ctx, profile_id)
    if not can_manage_profile(ctx, _ownership(row)):
        raise NotFoundError()

    if payload.display_name is not None and payload.display_name != row.display_name:
        await _assert_display_name_available(
            session,
            tenant_id=row.tenant_id,
            created_by=row.created_by,
            display_name=payload.display_name,
            exclude_id=row.id,
        )
        row.display_name = payload.display_name
    if payload.provider is not None:
        row.provider = payload.provider
    if payload.base_url is not None:
        base_url = normalize_base_url(payload.base_url)
        _assert_base_url_safe_for_scope(base_url, scope=row.scope)
        row.base_url = base_url
    if payload.model is not None:
        row.model = payload.model
    if payload.api_key is not None:
        config = load_model_gateway_config()
        ciphertext, iv = encrypt_secret(payload.api_key, config)
        row.api_key_ciphertext = ciphertext
        row.api_key_iv = iv
        row.api_key_mask = mask_secret(payload.api_key)
    if payload.is_multimodal is not None:
        row.is_multimodal = payload.is_multimodal
    if payload.enabled is not None:
        row.enabled = payload.enabled
    if payload.timeout_ms is not None:
        row.timeout_ms = payload.timeout_ms
    # 价格：出现在请求体里就写（含显式 null = 清空），不出现才是不改。
    for field in _PRICE_FIELDS:
        if field in payload.model_fields_set:
            setattr(row, field, getattr(payload, field))
    row.updated_at = now()
    await _flush_or_duplicate(session, row, add=False)
    return ModelProfileOut.from_row(row, ctx=ctx)


@router.delete("/{profile_id}", status_code=204, operation_id="deleteModelProfile", summary="删除模型配置")
async def delete_model_profile(
    profile_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.MODEL_KEY_CONFIGURE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> None:
    row = await _get_visible_row(session, ctx, profile_id)
    ownership = ProfileOwnership(tenant_id=row.tenant_id, scope=row.scope, created_by=row.created_by)
    if not can_manage_profile(ctx, ownership):
        raise NotFoundError()
    await session.delete(row)
    # tenant_settings.selected_model_profile_id 由 FK ON DELETE SET NULL 自动置空
    # （迁移 0001 已如此声明）；usage_records.model_profile_id 故意保留悬垂引用，见
    # 该表的模型注释——两者都不需要这里手动处理。


@router.post(
    "/{profile_id}/test",
    response_model=ModelTestResultOut,
    operation_id="testModelProfile",
    summary="连接测试",
)
async def test_model_profile(
    profile_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.MODEL_KEY_CONFIGURE))],
    session: Annotated[AsyncSession, Depends(get_session)],
    gateway: Annotated[ModelPort, Depends(model)],
) -> ModelTestResultOut:
    """走真实多模态路径（07 §3.4）。**只接受调用方有权管理的 profile**——platform scope

    的 id 在这个端点上一律 404，不能让任意教师用平台的 Key 无限点"测试连接"烧 token。

    ``gateway`` 用注入的 ``Depends(model)``（``MeteredModel``），**不是**裸
    ``get_model_gateway()``——连接测试要计费计额（07 §4.3："连接测试确实写用量"），
    直接调裸网关会绕开配额检查与用量落库这两件事。
    """
    row = await _get_visible_row(session, ctx, profile_id)
    ownership = ProfileOwnership(tenant_id=row.tenant_id, scope=row.scope, created_by=row.created_by)
    if not can_manage_profile(ctx, ownership):
        raise NotFoundError()

    try:
        resolved = await resolve_profile(session, tenant_id=ctx.tenant_id, requested_id=profile_id)
    except ModelNotConfiguredError:
        # 理论上不会发生（row 已经从 visible_profiles 里取出来），但 resolve_profile
        # 还会做 enabled/is_multimodal 过滤，停用的 profile 会在这里被拒绝。
        row.last_test_status = ModelTestStatus.FAILED
        row.last_test_message = "模型配置当前处于停用状态或不满足解析条件"
        row.last_tested_at = now()
        await session.flush()
        return ModelTestResultOut(ok=False, message=row.last_test_message)

    result: ConnectionTestResult = await run_connection_test(gateway, resolved)
    row.last_test_status = ModelTestStatus.SUCCESS if result.ok else ModelTestStatus.FAILED
    row.last_test_message = result.message
    row.last_tested_at = now()
    await session.flush()
    return ModelTestResultOut(ok=result.ok, message=result.message)


@router.post(
    "/{profile_id}/discover",
    response_model=DiscoverModelsOut,
    operation_id="discoverModelProfileModels",
    summary="用已保存的 Key 拉取服务商模型列表",
)
async def discover_model_profile_models(
    profile_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.MODEL_KEY_CONFIGURE))],
    session: Annotated[AsyncSession, Depends(get_session)],
    lister: Annotated[ModelListingPort, Depends(model_discovery)],
) -> DiscoverModelsOut:
    """编辑已有配置时用：Key 与 Base URL **都取已保存的值**，不接受请求体覆盖——否则等于允许

    任何能管理这条配置的人把已存的 Key 发到自己指定的地址去。
    """
    row = await _get_visible_row(session, ctx, profile_id)
    if not can_manage_profile(ctx, _ownership(row)):
        raise NotFoundError()
    resolved = resolved_profile_from_row(row)
    preset = infer_preset(row.base_url, load_presets())
    return await _discover(
        lister,
        preset=preset,
        protocol=row.provider,
        base_url=row.base_url,
        api_key=resolved.api_key.get_secret_value(),
    )


def _preset_out(preset: ModelPreset, vision_count: int) -> ModelPresetOut:
    return ModelPresetOut(
        id=preset.id,
        name=preset.name,
        protocol=preset.protocol,
        base_url=preset.base_url,
        list_strategy=preset.list_strategy.value,
        catalog_provider_id=preset.catalog_provider_id,
        logo=preset.logo,
        region=preset.region,
        docs_url=preset.docs_url,
        api_key_url=preset.api_key_url,
        note=preset.note,
        requires_api_key=preset.requires_api_key,
        vision_model_count=vision_count,
    )


async def _discover(
    lister: ModelListingPort,
    *,
    preset: ModelPreset | None,
    protocol: ModelProtocol,
    base_url: str,
    api_key: str | None,
) -> DiscoverModelsOut:
    catalog = load_model_catalog()
    outcome = await lister.list_models(
        ListingTarget(
            base_url=base_url,
            strategy=preset.list_strategy if preset else default_list_strategy(protocol),
            api_key=api_key,
            query=preset.list_query if preset else (),
        )
    )
    result: DiscoveryResult = build_discovery(
        outcome,
        provider=catalog.provider(preset.catalog_provider_id) if preset else None,
        strip_model_prefix=preset.strip_model_prefix if preset else None,
        rate=Decimal(str(settings.model_catalog_usd_to_cny_rate)),
    )
    return DiscoverModelsOut(
        listed=result.listed,
        warning_code=result.warning,
        items=[DiscoveredModelOut.from_domain(item) for item in result.items],
        usd_to_cny_rate=settings.model_catalog_usd_to_cny_rate,
        catalog_fetched_at=catalog.fetched_at,
    )


def _assert_base_url_safe_for_scope(base_url: str, *, scope: ModelProfileScope) -> None:
    """07 §3.3：只对 tenant/personal scope 做 SSRF 私有网段拒绝；platform scope 由运营负责。

    这里是**保存配置时的输入校验**：主机名解析不了就是填错了（422），不是 500。模型网关调用
    途中的 DNS 失败另有归类（``model_network_error``，可重试），不走这条路径。
    """
    if scope is ModelProfileScope.PLATFORM:
        return
    try:
        assert_public_host(base_url)
    except OSError as exc:  # socket.gaierror
        raise InvalidModelBaseUrlError("无法解析 Base URL 的主机名，检查地址是否填对") from exc
