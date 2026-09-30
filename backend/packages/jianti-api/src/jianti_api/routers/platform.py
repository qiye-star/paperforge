"""``/platform/*``：全部挂 ``require_ops``，业务池 token 一律 404（jianti-api/CLAUDE.md）。

**本阶段除了既有的最小探针 ``GET /platform/tenants`` 外，新增模型池与配额的薄 CRUD**
（07 §6.3）——目标 2「平台模型池与租户自带 Key 两条路径都能用」要求有一条真实路径能建出
``scope='platform'`` 的配置，否则没有任何入口。全部复用 ``routers/models.py`` 的
response model（``ModelProfileOut``/``ModelTestResultOut``），14 阶段替换这个文件的
完整实现时直接接管。跨租户账单聚合（``getPlatformUsageSummary``）与重算历史用量的 HTTP
入口（``repricePlatformModelProfileUsage``，07 §4.4 明确说这是"一条命令"，验收用的是
CLI）留占位给 14。

``require_ops`` **挂在 router 级的 ``dependencies=``**，不是逐端点挂——06 收紧的一条规则：
14 阶段往这个 router 加新端点时，少写一个装饰器就会把运营端点漏给业务池 token 的旧写法，
挂在 router 上就不存在这个漏洞（新端点自动继承）。

**这里的端点不挂 ``require(Action.MODEL_POOL_MANAGE)``**——``require()`` 的依赖链经过
``current_tenant``，而运营账号没有 ``tenant_members`` 行，会先撞上 403「账号尚未加入任何
空间」，把本该是 404 的语义弄错。且 ``TenantContext.role`` 永远取自 ``MembershipRole``
（没有 ``platform_admin``），``MODEL_POOL_MANAGE``/``QUOTA_MANAGE`` 在任何走
``require()`` 的端点上都结构上不可达（``tests/unit/test_ops_only_actions.py`` 钉住这条）。
闸门就是 router 级的 ``require_ops``。
"""

from __future__ import annotations

from datetime import datetime
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends
from pydantic import ConfigDict, Field
from pydantic.alias_generators import to_camel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.admin.reprice import apply_reprice_plan, build_reprice_plan
from jianti_adapters.auth.claims import TokenClaims
from jianti_adapters.db.enums import ModelTestStatus
from jianti_adapters.db.models.billing import ModelProfile, TenantQuota
from jianti_adapters.db.models.identity import Tenant
from jianti_adapters.models.config import load_model_gateway_config
from jianti_adapters.models.factory import get_model_gateway
from jianti_adapters.models.probe import ConnectionTestResult, run_connection_test
from jianti_adapters.models.registry import resolved_profile_from_row
from jianti_adapters.models.secret_box import encrypt_secret
from jianti_api.audit import audit
from jianti_api.deps import get_session, require_ops
from jianti_api.platform_models_schemas import RepriceIn
from jianti_api.routers.models import ModelProfileOut, ModelProfileUpdateIn, ModelTestResultOut
from jianti_api.schemas import CamelModel
from jianti_core.errors import NotFoundError, NotImplementedYetError
from jianti_core.time import now
from jianti_core.types import PLATFORM_TENANT_ID
from jianti_domains.audit import AuditAction
from jianti_domains.billing.base_url import normalize_base_url
from jianti_domains.billing.periods import period_bounds, reprice_window
from jianti_domains.billing.periods import period_bounds
from jianti_domains.billing.profiles import mask_secret
from jianti_domains.billing.quota import QuotaOnExceed, QuotaPeriod
from jianti_domains.model_calls import ModelProfileScope, ModelProtocol

_PRICE_FIELDS = (
    "input_price_per_million",
    "output_price_per_million",
    "cached_input_price_per_million",
    "cached_output_price_per_million",
)

router = APIRouter(prefix="/platform", tags=["platform"], dependencies=[Depends(require_ops)])


class TenantOut(CamelModel):
    id: UUID
    name: str
    kind: str
    status: str


class TenantListResponse(CamelModel):
    items: list[TenantOut]


@router.get("/tenants", response_model=TenantListResponse, operation_id="listPlatformTenantsProbe")
async def list_tenants(
    session: Annotated[AsyncSession, Depends(get_session)],
) -> TenantListResponse:
    rows = (await session.execute(select(Tenant).order_by(Tenant.name))).scalars().all()
    return TenantListResponse(
        items=[TenantOut(id=t.id, name=t.name, kind=t.kind.value, status=t.status.value) for t in rows]
    )


# ── 平台模型池（07 §6.3）────────────────────────────────────────────────


class ModelProfileListOut(CamelModel):
    items: list[ModelProfileOut]


class PlatformModelProfileIn(CamelModel):
    """没有 ``scope`` 字段——这条路径只创建 platform scope，不需要用户指定。"""

    model_config = ConfigDict(extra="forbid")
    display_name: str = Field(min_length=1, max_length=200)
    provider: ModelProtocol
    base_url: str = Field(min_length=1)
    model: str = Field(min_length=1, max_length=200)
    api_key: str = Field(min_length=1)
    is_multimodal: bool = True
    timeout_ms: int = Field(90_000, ge=1_000, le=600_000)
    input_price_per_million: float | None = None
    output_price_per_million: float | None = None
    cached_input_price_per_million: float | None = None
    cached_output_price_per_million: float | None = None


async def _get_platform_row(session: AsyncSession, profile_id: UUID) -> ModelProfile:
    stmt = select(ModelProfile).where(
        ModelProfile.id == profile_id,
        ModelProfile.tenant_id == PLATFORM_TENANT_ID,
        ModelProfile.scope == ModelProfileScope.PLATFORM,
    )
    row = (await session.execute(stmt)).scalar_one_or_none()
    if row is None:
        raise NotFoundError()
    return row


@router.get(
    "/model-profiles",
    response_model=ModelProfileListOut,
    operation_id="listPlatformModelProfiles",
    summary="平台模型池列表",
)
async def list_platform_model_profiles(
    session: Annotated[AsyncSession, Depends(get_session)],
) -> ModelProfileListOut:
    stmt = select(ModelProfile).where(
        ModelProfile.tenant_id == PLATFORM_TENANT_ID, ModelProfile.scope == ModelProfileScope.PLATFORM
    )
    rows = (await session.execute(stmt)).scalars().all()
    return ModelProfileListOut(items=[ModelProfileOut.from_platform_row(row) for row in rows])


@router.post(
    "/model-profiles",
    response_model=ModelProfileOut,
    status_code=201,
    operation_id="createPlatformModelProfile",
    summary="新增平台模型池配置",
)
async def create_platform_model_profile(
    payload: PlatformModelProfileIn,
    session: Annotated[AsyncSession, Depends(get_session)],
    claims: Annotated[TokenClaims, Depends(require_ops)],
) -> ModelProfileOut:
    """platform scope 由运营负责，07 §3.3 的 SSRF 私有网段拒绝不对这条路径生效——

    运营配的 base URL 默认可信，不像业务池那样可能来自任意教师的输入。
    """
    base_url = normalize_base_url(payload.base_url)
    config = load_model_gateway_config()
    ciphertext, iv = encrypt_secret(payload.api_key, config)
    row = ModelProfile(
        tenant_id=PLATFORM_TENANT_ID,
        display_name=payload.display_name,
        provider=payload.provider,
        scope=ModelProfileScope.PLATFORM,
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
        created_by=None,  # platform scope 不记创建者——见迁移 0004 的两条部分唯一索引
    )
    session.add(row)
    await session.flush()
    await audit(
        session,
        claims,
        tenant_id=PLATFORM_TENANT_ID,
        action=AuditAction.MODEL_PROFILE_CREATE,
        target_type="model_profile",
        target_id=row.id,
        detail={"displayName": row.display_name, "provider": row.provider.value, "model": row.model},
    )
    return ModelProfileOut.from_platform_row(row)


@router.patch(
    "/model-profiles/{profile_id}",
    response_model=ModelProfileOut,
    operation_id="updatePlatformModelProfile",
    summary="修改平台模型池配置",
)
async def update_platform_model_profile(
    profile_id: UUID,
    payload: ModelProfileUpdateIn,
    session: Annotated[AsyncSession, Depends(get_session)],
    claims: Annotated[TokenClaims, Depends(require_ops)],
) -> ModelProfileOut:
    """价格字段出现在请求体里就写（含显式 ``null`` = 清空），不出现才是不改——与租户路由一致。

    审计只记改了哪些字段名，不记值（尤其不记 API Key）。
    """
    row = await _get_platform_row(session, profile_id)
    changed: list[str] = []
    if payload.display_name is not None:
        row.display_name = payload.display_name
        changed.append("displayName")
    if payload.provider is not None:
        row.provider = payload.provider
        changed.append("provider")
    if payload.base_url is not None:
        row.base_url = normalize_base_url(payload.base_url)
        changed.append("baseUrl")
    if payload.model is not None:
        row.model = payload.model
        changed.append("model")
    if payload.api_key is not None:
        config = load_model_gateway_config()
        ciphertext, iv = encrypt_secret(payload.api_key, config)
        row.api_key_ciphertext = ciphertext
        row.api_key_iv = iv
        row.api_key_mask = mask_secret(payload.api_key)
        changed.append("apiKey")
    if payload.is_multimodal is not None:
        row.is_multimodal = payload.is_multimodal
        changed.append("isMultimodal")
    if payload.enabled is not None:
        row.enabled = payload.enabled
        changed.append("enabled")
    if payload.timeout_ms is not None:
        row.timeout_ms = payload.timeout_ms
        changed.append("timeoutMs")
    for field in _PRICE_FIELDS:
        if field in payload.model_fields_set:
            setattr(row, field, getattr(payload, field))
            changed.append(to_camel(field))
    row.updated_at = now()
    await session.flush()
    await audit(
        session,
        claims,
        tenant_id=PLATFORM_TENANT_ID,
        action=AuditAction.MODEL_PROFILE_UPDATE,
        target_type="model_profile",
        target_id=row.id,
        detail={"fields": changed},
    )
    return ModelProfileOut.from_platform_row(row)


@router.delete(
    "/model-profiles/{profile_id}",
    status_code=204,
    operation_id="deletePlatformModelProfile",
    summary="删除平台模型池配置",
)
async def delete_platform_model_profile(
    profile_id: UUID,
    session: Annotated[AsyncSession, Depends(get_session)],
    claims: Annotated[TokenClaims, Depends(require_ops)],
) -> None:
    row = await _get_platform_row(session, profile_id)
    detail = {"displayName": row.display_name, "model": row.model}
    await session.delete(row)
    await audit(
        session,
        claims,
        tenant_id=PLATFORM_TENANT_ID,
        action=AuditAction.MODEL_PROFILE_DELETE,
        target_type="model_profile",
        target_id=profile_id,
        detail=detail,
    )


@router.post(
    "/model-profiles/{profile_id}/test",
    response_model=ModelTestResultOut,
    operation_id="testPlatformModelProfile",
    summary="平台模型池连接测试",
)
async def test_platform_model_profile(
    profile_id: UUID,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> ModelTestResultOut:
    """走真实多模态路径（07 §3.4），与 ``routers/models.py::test_model_profile`` 同一套

    ``run_connection_test``。运营端点不经过 ``MeteredModel``——平台池的连接测试不计
    租户配额（配额只约束租户对平台池的**使用**，不约束运营自己校验一条新配置能不能用）。
    """
    row = await _get_platform_row(session, profile_id)
    resolved = resolved_profile_from_row(row)
    result: ConnectionTestResult = await run_connection_test(get_model_gateway(), resolved)
    row.last_test_status = ModelTestStatus.SUCCESS if result.ok else ModelTestStatus.FAILED
    row.last_test_message = result.message
    row.last_tested_at = now()
    await session.flush()
    return ModelTestResultOut(ok=result.ok, message=result.message)


class RepriceResultOut(CamelModel):
    """``apply=false`` 是演练（只算不写）；命中行数超过 ``maxRows`` 时 ``abortedReason`` 非空、

    ``applied=false``、两个合计为 ``null``。``newTotalCny`` 里无单价的行按 0 计（与 CLI 同口径）。
    """

    row_count: int
    old_total_cny: float | None
    new_total_cny: float | None
    applied: bool = False
    aborted_reason: str | None = None


_DEFAULT_REPRICE_MAX_ROWS = 100_000


@router.post(
    "/model-profiles/{profile_id}/reprice",
    response_model=RepriceResultOut,
    status_code=200,
    operation_id="repricePlatformModelProfileUsage",
    summary="按当前单价重算历史用量（默认演练，apply=true 才写）",
)
async def reprice_platform_model_profile_usage(
    profile_id: UUID,
    payload: RepriceIn,
    session: Annotated[AsyncSession, Depends(get_session)],
    claims: Annotated[TokenClaims, Depends(require_ops)],
) -> RepriceResultOut:
    await _get_platform_row(session, profile_id)
    from_iso = payload.from_date.isoformat() if payload.from_date else None
    to_iso = payload.to_date.isoformat() if payload.to_date else None
    window = reprice_window(from_iso, to_iso)
    max_rows = payload.max_rows or _DEFAULT_REPRICE_MAX_ROWS
    plan = await build_reprice_plan(session, profile_id, window=window, max_rows=max_rows)
    if plan.aborted_reason is not None:
        return RepriceResultOut(
            row_count=plan.row_count,
            old_total_cny=None,
            new_total_cny=None,
            applied=False,
            aborted_reason=plan.aborted_reason,
        )
    applied = False
    if payload.apply:
        await apply_reprice_plan(session, plan)
        applied = True
        await audit(
            session,
            claims,
            tenant_id=PLATFORM_TENANT_ID,
            action=AuditAction.MODEL_PROFILE_REPRICE,
            target_type="model_profile",
            target_id=profile_id,
            detail={
                "rowCount": plan.row_count,
                "oldTotalCny": str(plan.old_total),
                "newTotalCny": str(plan.new_total),
                "from": from_iso,
                "to": to_iso,
            },
        )
    return RepriceResultOut(
        row_count=plan.row_count,
        old_total_cny=float(plan.old_total),
        new_total_cny=float(plan.new_total),
        applied=applied,
    )


# ── 租户配额（07 §6.3）──────────────────────────────────────────────────


class TenantQuotaOut(CamelModel):
    period: QuotaPeriod
    on_exceed: QuotaOnExceed
    max_input_tokens: int | None
    max_output_tokens: int | None
    max_pages: int | None
    max_variations: int | None
    reset_at: datetime


class TenantQuotaListOut(CamelModel):
    items: list[TenantQuotaOut]


class TenantQuotaIn(CamelModel):
    model_config = ConfigDict(extra="forbid")
    #: 限额 ``>= 0``；``None`` 表示不限。
    max_input_tokens: int | None = Field(None, ge=0)
    max_output_tokens: int | None = Field(None, ge=0)
    max_pages: int | None = Field(None, ge=0)
    max_variations: int | None = Field(None, ge=0)
    on_exceed: QuotaOnExceed = QuotaOnExceed.BLOCK


@router.get(
    "/tenants/{tenant_id}/quotas",
    response_model=TenantQuotaListOut,
    operation_id="listTenantQuotas",
    summary="租户配额列表",
)
async def list_tenant_quotas(
    tenant_id: UUID,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> TenantQuotaListOut:
    if await session.get(Tenant, tenant_id) is None:
        raise NotFoundError()
    rows = (
        await session.execute(select(TenantQuota).where(TenantQuota.tenant_id == tenant_id))
    ).scalars().all()
    return TenantQuotaListOut(
        items=[
            TenantQuotaOut(
                period=row.period,
                on_exceed=row.on_exceed,
                max_input_tokens=row.max_input_tokens,
                max_output_tokens=row.max_output_tokens,
                max_pages=row.max_pages,
                max_variations=row.max_variations,
                reset_at=row.reset_at,
            )
            for row in rows
        ]
    )


@router.put(
    "/tenants/{tenant_id}/quotas/{period}",
    response_model=TenantQuotaOut,
    operation_id="upsertTenantQuota",
    summary="设置租户配额",
)
async def upsert_tenant_quota(
    tenant_id: UUID,
    period: QuotaPeriod,
    payload: TenantQuotaIn,
    session: Annotated[AsyncSession, Depends(get_session)],
    claims: Annotated[TokenClaims, Depends(require_ops)],
) -> TenantQuotaOut:
    """``reset_at`` 服务端算，不接受客户端传值——纯展示字段，真实的配额窗口一律由

    ``period_bounds()`` 现算（见 ``jianti_domains.billing.quota.TenantQuota`` 的
    模型注释）。这里只是给前端一个"下次几号刷新"的提示。
    """
    if await session.get(Tenant, tenant_id) is None:
        raise NotFoundError()

    stmt = select(TenantQuota).where(TenantQuota.tenant_id == tenant_id, TenantQuota.period == period)
    row = (await session.execute(stmt)).scalar_one_or_none()
    _, window_end = period_bounds(period, now())
    if row is None:
        row = TenantQuota(
            tenant_id=tenant_id,
            period=period,
            max_input_tokens=payload.max_input_tokens,
            max_output_tokens=payload.max_output_tokens,
            max_pages=payload.max_pages,
            max_variations=payload.max_variations,
            on_exceed=payload.on_exceed,
            reset_at=window_end,
        )
        session.add(row)
    else:
        row.max_input_tokens = payload.max_input_tokens
        row.max_output_tokens = payload.max_output_tokens
        row.max_pages = payload.max_pages
        row.max_variations = payload.max_variations
        row.on_exceed = payload.on_exceed
        row.reset_at = window_end
    await session.flush()
    await audit(
        session,
        claims,
        tenant_id=tenant_id,
        action=AuditAction.QUOTA_UPSERT,
        target_type="tenant_quota",
        target_id=period.value,
        detail={
            "period": period.value,
            "onExceed": payload.on_exceed.value,
            "maxInputTokens": payload.max_input_tokens,
            "maxOutputTokens": payload.max_output_tokens,
            "maxPages": payload.max_pages,
            "maxVariations": payload.max_variations,
        },
    )
    return TenantQuotaOut(
        period=row.period,
        on_exceed=row.on_exceed,
        max_input_tokens=row.max_input_tokens,
        max_output_tokens=row.max_output_tokens,
        max_pages=row.max_pages,
        max_variations=row.max_variations,
        reset_at=row.reset_at,
    )


@router.delete(
    "/tenants/{tenant_id}/quotas/{period}",
    status_code=204,
    operation_id="deleteTenantQuota",
    summary="删除租户配额",
)
async def delete_tenant_quota(
    tenant_id: UUID,
    period: QuotaPeriod,
    session: Annotated[AsyncSession, Depends(get_session)],
    claims: Annotated[TokenClaims, Depends(require_ops)],
) -> None:
    if await session.get(Tenant, tenant_id) is None:
        raise NotFoundError()
    stmt = select(TenantQuota).where(TenantQuota.tenant_id == tenant_id, TenantQuota.period == period)
    row = (await session.execute(stmt)).scalar_one_or_none()
    if row is None:
        raise NotFoundError()
    await session.delete(row)
    await session.flush()
    await audit(
        session,
        claims,
        tenant_id=tenant_id,
        action=AuditAction.QUOTA_DELETE,
        target_type="tenant_quota",
        target_id=period.value,
        detail={"period": period.value},
    )
