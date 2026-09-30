"""B4：运营端配额总览（``GET /platform/quotas``）与跨租户用量聚合（``GET /platform/usage``）。

router 级挂 ``require_ops``（业务池令牌一律 404）。用量聚合用 SQL ``GROUP BY`` 出令牌/成本，
页数另用一条 ``DISTINCT`` 查询按 ``(文档, 页码)`` 去重后在 Python 里展开（与
``jianti_domains.billing.usage_summary`` 口径一致），避免把整月明细行全部拉进内存。
"""

from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass, field
from decimal import Decimal
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models.billing import ModelProfile, TenantQuota, UsageRecord
from jianti_adapters.db.models.identity import Tenant
from jianti_adapters.models.repository import SqlUsageRepository
from jianti_api.deps import get_session, require_ops
from jianti_api.pagination import Page, Pagination
from jianti_api.platform_billing_schemas import (
    PlatformQuotaBreachOut,
    PlatformQuotaLimitsOut,
    PlatformQuotaListParams,
    PlatformQuotaOut,
    PlatformQuotaUsedOut,
    PlatformUsageRowOut,
    PlatformUsageSubtotalOut,
    PlatformUsageSummaryOut,
)
from jianti_core.errors import NotFoundError
from jianti_core.time import now
from jianti_core.types import PLATFORM_TENANT_ID
from jianti_domains.billing.periods import month_bounds, parse_month, period_bounds
from jianti_domains.billing.quota import QuotaDelta, QuotaLimits, evaluate_quota
from jianti_domains.model_calls import ModelProfileScope, UsagePurpose

router = APIRouter(prefix="/platform", tags=["platform"], dependencies=[Depends(require_ops)])


@router.get(
    "/quotas",
    response_model=Page[PlatformQuotaOut],
    status_code=200,
    operation_id="listPlatformQuotas",
    summary="全租户配额总览（已用/上限）",
)
async def list_platform_quotas(
    session: Annotated[AsyncSession, Depends(get_session)],
    params: Annotated[PlatformQuotaListParams, Query()],
) -> Page[PlatformQuotaOut]:
    filters = [Tenant.id != PLATFORM_TENANT_ID]
    if params.q:
        filters.append(func.lower(Tenant.name).contains(params.q.strip().lower(), autoescape=True))

    total = (
        await session.execute(
            select(func.count())
            .select_from(TenantQuota)
            .join(Tenant, Tenant.id == TenantQuota.tenant_id)
            .where(*filters)
        )
    ).scalar_one()
    rows = (
        await session.execute(
            select(TenantQuota, Tenant)
            .join(Tenant, Tenant.id == TenantQuota.tenant_id)
            .where(*filters)
            .order_by(Tenant.name, Tenant.id, TenantQuota.period)
            .offset((params.page - 1) * params.page_size)
            .limit(params.page_size)
        )
    ).all()

    at = now()
    items: list[PlatformQuotaOut] = []
    for quota, tenant in rows:
        limits = QuotaLimits(
            period=quota.period,
            on_exceed=quota.on_exceed,
            max_input_tokens=quota.max_input_tokens,
            max_output_tokens=quota.max_output_tokens,
            max_pages=quota.max_pages,
            max_variations=quota.max_variations,
        )
        start, end = period_bounds(quota.period, at)
        used = await SqlUsageRepository(session, tenant.id).period_total(tenant.id, start, end)
        breaches = evaluate_quota(limits, used, QuotaDelta())
        items.append(
            PlatformQuotaOut(
                tenant_id=tenant.id,
                tenant_name=tenant.name,
                tenant_status=tenant.status.value,
                period=quota.period,
                on_exceed=quota.on_exceed,
                window_start=start,
                window_end=end,
                reset_at=quota.reset_at,
                limits=PlatformQuotaLimitsOut(
                    max_input_tokens=quota.max_input_tokens,
                    max_output_tokens=quota.max_output_tokens,
                    max_pages=quota.max_pages,
                    max_variations=quota.max_variations,
                ),
                used=PlatformQuotaUsedOut(
                    input_tokens=used.input_tokens,
                    output_tokens=used.output_tokens,
                    pages=used.pages,
                    variations=used.variations,
                ),
                breaches=[
                    PlatformQuotaBreachOut(
                        limit_name=b.limit_name, used=b.used, limit=b.limit, blocking=b.blocking
                    )
                    for b in breaches
                ],
                breaching=bool(breaches),
            )
        )
    return Page[PlatformQuotaOut](items=items, pagination=Pagination.build(params, total=total))


# ── 跨租户用量聚合 ────────────────────────────────────────────────────────


@dataclass(slots=True)
class _Agg:
    display_name: str | None
    provider: str
    model: str
    deleted: bool
    input_tokens: int = 0
    output_tokens: int = 0
    cached_tokens: int = 0
    cost: Decimal | None = None
    unpriced: int = 0
    pages: set[tuple[UUID, int]] = field(default_factory=set)


@dataclass(slots=True)
class _Sum:
    input_tokens: int = 0
    output_tokens: int = 0
    cached_tokens: int = 0
    pages: int = 0
    cost: Decimal | None = None
    unpriced: int = 0

    def add(self, agg: _Agg) -> None:
        self.input_tokens += agg.input_tokens
        self.output_tokens += agg.output_tokens
        self.cached_tokens += agg.cached_tokens
        self.pages += len(agg.pages)
        self.unpriced += agg.unpriced
        if agg.cost is not None:
            self.cost = agg.cost if self.cost is None else self.cost + agg.cost


def _cost(value: Decimal | None) -> float | None:
    return float(value) if value is not None else None


_SCOPE_ORDER = {ModelProfileScope.PLATFORM: 0, ModelProfileScope.TENANT: 1, ModelProfileScope.PERSONAL: 2}

_AggKey = tuple[UUID, ModelProfileScope, str]


@router.get(
    "/usage",
    response_model=PlatformUsageSummaryOut,
    status_code=200,
    operation_id="getPlatformUsageSummary",
    summary="跨租户用量聚合（租户 x 月 x 模型）",
)
async def get_platform_usage_summary(
    session: Annotated[AsyncSession, Depends(get_session)],
    month: Annotated[str, Query(pattern=r"^\d{4}-\d{2}$")],
    tenant_id: Annotated[UUID | None, Query(alias="tenantId")] = None,
) -> PlatformUsageSummaryOut:
    year, month_num = parse_month(month)
    start, end = month_bounds(year, month_num)
    if tenant_id is not None and await session.get(Tenant, tenant_id) is None:
        raise NotFoundError()

    filters = [UsageRecord.created_at >= start, UsageRecord.created_at < end]
    if tenant_id is not None:
        filters.append(UsageRecord.tenant_id == tenant_id)
    group_cols = (
        UsageRecord.tenant_id,
        UsageRecord.scope,
        UsageRecord.model_profile_id,
        UsageRecord.provider,
        UsageRecord.model,
    )

    grouped = (
        await session.execute(
            select(
                *group_cols,
                func.sum(UsageRecord.input_tokens),
                func.sum(UsageRecord.output_tokens),
                func.sum(UsageRecord.cached_input_tokens + UsageRecord.cached_output_tokens),
                func.sum(UsageRecord.cost_cny),
                func.count(),
                func.count(UsageRecord.cost_cny),
            )
            .where(*filters)
            .group_by(*group_cols)
        )
    ).all()
    if not grouped:
        return PlatformUsageSummaryOut(month=month, items=[], subtotals=[], totals=[])

    pages_rows = (
        await session.execute(
            select(*group_cols, UsageRecord.document_id, UsageRecord.page_number, UsageRecord.page_count)
            .where(
                *filters,
                UsageRecord.purpose == UsagePurpose.PAGE_EXTRACTION,
                UsageRecord.document_id.is_not(None),
            )
            .distinct()
        )
    ).all()

    profile_ids = {row[2] for row in grouped if row[2] is not None}
    labels: dict[UUID, tuple[str, str, str]] = {}
    if profile_ids:
        found = await session.execute(
            select(
                ModelProfile.id, ModelProfile.display_name, ModelProfile.provider, ModelProfile.model
            ).where(ModelProfile.id.in_(profile_ids))
        )
        labels = {pid: (name, provider.value, model) for pid, name, provider, model in found}
    tenants = {
        tid: name
        for tid, name in await session.execute(
            select(Tenant.id, Tenant.name).where(Tenant.id.in_({row[0] for row in grouped}))
        )
    }

    aggs: dict[_AggKey, _Agg] = {}

    def slot(tid: UUID, scope: ModelProfileScope, profile_id: UUID | None, provider: str, model: str) -> _Agg:
        label = labels.get(profile_id) if profile_id is not None else None
        key = str(profile_id) if label and profile_id is not None else f"deleted:{provider}:{model}"
        agg = aggs.get((tid, scope, key))
        if agg is None:
            agg = _Agg(
                display_name=label[0] if label else None,
                provider=label[1] if label else provider,
                model=label[2] if label else model,
                deleted=label is None,
            )
            aggs[(tid, scope, key)] = agg
        return agg

    for tid, scope, profile_id, provider, model, in_tok, out_tok, cached, cost, calls, priced in grouped:
        agg = slot(tid, ModelProfileScope(scope), profile_id, provider, model)
        agg.input_tokens += int(in_tok or 0)
        agg.output_tokens += int(out_tok or 0)
        agg.cached_tokens += int(cached or 0)
        agg.unpriced += int(calls) - int(priced)
        if int(priced) and cost is not None:
            dec = Decimal(str(cost))
            agg.cost = dec if agg.cost is None else agg.cost + dec
    for tid, scope, profile_id, provider, model, doc_id, page_number, page_count in pages_rows:
        agg = slot(tid, ModelProfileScope(scope), profile_id, provider, model)
        pages = [page_number] if page_number is not None else range(1, max(1, page_count) + 1)
        agg.pages.update((doc_id, p) for p in pages)

    def order(key: _AggKey) -> tuple[str, str, int, str]:
        return (tenants.get(key[0], ""), str(key[0]), _SCOPE_ORDER[key[1]], key[2])

    rows_out: list[PlatformUsageRowOut] = []
    subtotal: dict[tuple[UUID, ModelProfileScope], _Sum] = defaultdict(_Sum)
    total: dict[ModelProfileScope, _Sum] = defaultdict(_Sum)
    for tid, scope, key in sorted(aggs, key=order):
        agg = aggs[(tid, scope, key)]
        rows_out.append(
            PlatformUsageRowOut(
                tenant_id=tid,
                tenant_name=tenants.get(tid, ""),
                scope=scope,
                month=month,
                profile_key=key,
                display_name=agg.display_name,
                provider=agg.provider,
                model=agg.model,
                deleted=agg.deleted,
                input_tokens=agg.input_tokens,
                output_tokens=agg.output_tokens,
                cached_tokens=agg.cached_tokens,
                pages=len(agg.pages),
                cost_cny=_cost(agg.cost),
                unpriced_record_count=agg.unpriced,
            )
        )
        subtotal[(tid, scope)].add(agg)
        total[scope].add(agg)

    def out(tid: UUID | None, scope: ModelProfileScope, s: _Sum) -> PlatformUsageSubtotalOut:
        return PlatformUsageSubtotalOut(
            tenant_id=tid,
            tenant_name=tenants.get(tid) if tid is not None else None,
            scope=scope,
            input_tokens=s.input_tokens,
            output_tokens=s.output_tokens,
            cached_tokens=s.cached_tokens,
            pages=s.pages,
            cost_cny=_cost(s.cost),
            unpriced_record_count=s.unpriced,
        )

    return PlatformUsageSummaryOut(
        month=month,
        items=rows_out,
        subtotals=[out(tid, scope, s) for (tid, scope), s in subtotal.items()],
        totals=[out(None, scope, total[scope]) for scope in sorted(total, key=_SCOPE_ORDER.__getitem__)],
    )
