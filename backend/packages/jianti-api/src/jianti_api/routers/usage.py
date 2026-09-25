"""``/usage``：用量明细、按模型聚合的月度汇总、配额状态。全部挂

``require(Action.USAGE_VIEW)``；教师是 ``◐``（仅自己），校管/运营是 ``●``——细粒度过滤
落在 ``jianti_domains.billing.access.usage_visibility()``。``GET /usage/quota`` 是这条
◐ 规则的显式例外：配额是租户级事实，教师被 ``quota_exceeded`` 拦下时必须能看到"本校本月
页数用了多少"才知道找谁，见该函数的说明。
"""

from __future__ import annotations

from datetime import datetime
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.attributes import InstrumentedAttribute

from jianti_adapters.db.models.billing import ModelProfile, TenantQuota, UsageRecord
from jianti_adapters.models.repository import SqlUsageRepository
from jianti_api.deps import get_session, require
from jianti_api.pagination import Page, PageParams, Pagination, SortKey, parse_sort
from jianti_api.schemas import CamelModel
from jianti_core.time import now
from jianti_core.types import TenantContext
from jianti_domains.billing.access import usage_visibility
from jianti_domains.billing.periods import month_bounds, parse_month, period_bounds
from jianti_domains.billing.quota import (
    QuotaBreach,
    QuotaDelta,
    QuotaLimits,
    QuotaOnExceed,
    QuotaPeriod,
    evaluate_quota,
)
from jianti_domains.identity.policy import Action
from jianti_domains.model_calls import ModelProfileScope, UsagePurpose

router = APIRouter(prefix="/usage", tags=["usage"])


class UsageRecordOut(CamelModel):
    id: UUID
    model_profile_id: UUID | None
    user_id: UUID | None
    scope: ModelProfileScope
    document_id: UUID | None
    page_number: int | None
    page_count: int
    purpose: UsagePurpose
    provider: str
    model: str
    input_tokens: int
    output_tokens: int
    cached_input_tokens: int
    cached_output_tokens: int
    input_price_per_million: float | None
    output_price_per_million: float | None
    cached_input_price_per_million: float | None
    cached_output_price_per_million: float | None
    #: 未配价格时是 None 不是 0——07 §4.2，与 ModelProfileOut 的四档价格同款注脚。
    cost_cny: float | None
    created_at: datetime


_SORT_COLUMNS: dict[str, InstrumentedAttribute[object]] = {
    "createdAt": UsageRecord.created_at,
    "costCny": UsageRecord.cost_cny,
    "id": UsageRecord.id,
}
_SORT_ALLOWED = frozenset(_SORT_COLUMNS) - {"id"}  # id 由 parse_sort 自动追加，不进白名单


class UsageListParams(PageParams):
    month: str | None = None
    purpose: UsagePurpose | None = None
    model_profile_id: UUID | None = None


@router.get("", response_model=Page[UsageRecordOut], operation_id="listUsageRecords", summary="用量明细")
async def list_usage_records(
    ctx: Annotated[TenantContext, Depends(require(Action.USAGE_VIEW))],
    session: Annotated[AsyncSession, Depends(get_session)],
    params: Annotated[UsageListParams, Query()],
) -> Page[UsageRecordOut]:
    sort_keys = parse_sort(params.sort, allowed=_SORT_ALLOWED, default=(SortKey("createdAt", True),))

    filters = [UsageRecord.tenant_id == ctx.tenant_id]
    visibility = usage_visibility(ctx)
    if visibility.user_id is not None:
        filters.append(UsageRecord.user_id == visibility.user_id)
    if params.month is not None:
        year, month = parse_month(params.month)
        start, end = month_bounds(year, month)
        filters.append(UsageRecord.created_at >= start)
        filters.append(UsageRecord.created_at < end)
    if params.purpose is not None:
        filters.append(UsageRecord.purpose == params.purpose)
    if params.model_profile_id is not None:
        filters.append(UsageRecord.model_profile_id == params.model_profile_id)

    count_stmt = select(func.count()).select_from(UsageRecord).where(*filters)
    total = (await session.execute(count_stmt)).scalar_one()

    stmt = select(UsageRecord).where(*filters)
    for key in sort_keys:
        column = _SORT_COLUMNS[key.field]
        stmt = stmt.order_by(column.desc() if key.descending else column.asc())
    stmt = stmt.offset((params.page - 1) * params.page_size).limit(params.page_size)
    rows = (await session.execute(stmt)).scalars().all()

    return Page[UsageRecordOut](
        items=[UsageRecordOut.model_validate(row) for row in rows],
        pagination=Pagination.build(params, total=total),
    )


class UsageProfileSummaryOut(CamelModel):
    #: 存在的 profile 是它的 UUID 字符串；已删除的 profile 归入
    #: ``deleted:{provider}:{model}`` 桶（14 §2.4，不丢数据）。
    profile_key: str
    provider: str
    model: str
    input_tokens: int
    output_tokens: int
    cached_input_tokens: int
    cached_output_tokens: int
    call_count: int
    cost_cny: float | None


class UsageTotalsOut(CamelModel):
    input_tokens: int
    output_tokens: int
    cached_input_tokens: int
    cached_output_tokens: int
    cost_cny: float | None


class UsageSummaryOut(CamelModel):
    month: str
    items: list[UsageProfileSummaryOut]
    totals: UsageTotalsOut


@router.get(
    "/summary", response_model=UsageSummaryOut, operation_id="getUsageSummary", summary="按模型的月度用量汇总"
)
async def get_usage_summary(
    ctx: Annotated[TenantContext, Depends(require(Action.USAGE_VIEW))],
    session: Annotated[AsyncSession, Depends(get_session)],
    month: Annotated[str, Query(pattern=r"^\d{4}-\d{2}$")],
) -> UsageSummaryOut:
    """旧接口 ``GET /api/model-usage`` 的替代。**取消了旧接口的 ``timezoneOffset`` query

    参数**——月边界由服务端按 Asia/Shanghai 固定计算（``docs/rebuild/04`` R4 移交行的
    要求），客户端不再能把账单月份挪走。这是对旧系统的破坏性变更，见 07 执行记录。
    """
    year, month_num = parse_month(month)
    start, end = month_bounds(year, month_num)

    filters = [
        UsageRecord.tenant_id == ctx.tenant_id,
        UsageRecord.created_at >= start,
        UsageRecord.created_at < end,
    ]
    visibility = usage_visibility(ctx)
    if visibility.user_id is not None:
        filters.append(UsageRecord.user_id == visibility.user_id)

    # 按 model_profile_id 分组聚合——provider/model 取组内任意一行的快照值即可（同一
    # profile_id 理论上对应同一 provider/model，即便历史上曾经改过名，取哪个都是近似）。
    group_stmt = (
        select(
            UsageRecord.model_profile_id,
            func.max(UsageRecord.provider).label("provider"),
            func.max(UsageRecord.model).label("model"),
            func.coalesce(func.sum(UsageRecord.input_tokens), 0).label("input_tokens"),
            func.coalesce(func.sum(UsageRecord.output_tokens), 0).label("output_tokens"),
            func.coalesce(func.sum(UsageRecord.cached_input_tokens), 0).label("cached_input_tokens"),
            func.coalesce(func.sum(UsageRecord.cached_output_tokens), 0).label("cached_output_tokens"),
            func.sum(UsageRecord.cost_cny).label("cost_cny"),
            func.count().label("call_count"),
        )
        .where(*filters)
        .group_by(UsageRecord.model_profile_id)
    )
    grouped = (await session.execute(group_stmt)).all()

    profile_ids = {row.model_profile_id for row in grouped if row.model_profile_id is not None}
    existing_ids: set[UUID] = set()
    if profile_ids:
        existing_stmt = select(ModelProfile.id).where(ModelProfile.id.in_(profile_ids))
        existing_ids = set((await session.execute(existing_stmt)).scalars().all())

    # 按最终展示用的 profile_key 再合并一次——两个已删除的 profile 若恰好 provider/model
    # 相同，应该落进同一个 deleted:{provider}:{model} 桶，不是各自一行。
    merged: dict[str, UsageProfileSummaryOut] = {}
    for row in grouped:
        if row.model_profile_id is not None and row.model_profile_id in existing_ids:
            profile_key = str(row.model_profile_id)
        else:
            profile_key = f"deleted:{row.provider}:{row.model}"
        existing = merged.get(profile_key)
        cost = float(row.cost_cny) if row.cost_cny is not None else None
        if existing is None:
            merged[profile_key] = UsageProfileSummaryOut(
                profile_key=profile_key,
                provider=row.provider,
                model=row.model,
                input_tokens=row.input_tokens,
                output_tokens=row.output_tokens,
                cached_input_tokens=row.cached_input_tokens,
                cached_output_tokens=row.cached_output_tokens,
                call_count=row.call_count,
                cost_cny=cost,
            )
        else:
            merged[profile_key] = UsageProfileSummaryOut(
                profile_key=profile_key,
                provider=existing.provider,
                model=existing.model,
                input_tokens=existing.input_tokens + row.input_tokens,
                output_tokens=existing.output_tokens + row.output_tokens,
                cached_input_tokens=existing.cached_input_tokens + row.cached_input_tokens,
                cached_output_tokens=existing.cached_output_tokens + row.cached_output_tokens,
                call_count=existing.call_count + row.call_count,
                cost_cny=(
                    (existing.cost_cny or 0.0) + cost
                    if cost is not None
                    else existing.cost_cny
                ),
            )

    items = list(merged.values())
    totals = UsageTotalsOut(
        input_tokens=sum(item.input_tokens for item in items),
        output_tokens=sum(item.output_tokens for item in items),
        cached_input_tokens=sum(item.cached_input_tokens for item in items),
        cached_output_tokens=sum(item.cached_output_tokens for item in items),
        cost_cny=sum((item.cost_cny for item in items if item.cost_cny is not None), 0.0) or None
        if any(item.cost_cny is not None for item in items)
        else None,
    )
    return UsageSummaryOut(month=month, items=items, totals=totals)


class QuotaLimitsOut(CamelModel):
    max_input_tokens: int | None
    max_output_tokens: int | None
    max_pages: int | None
    max_variations: int | None


class QuotaUsedOut(CamelModel):
    input_tokens: int
    output_tokens: int
    pages: int
    variations: int


class QuotaBreachOut(CamelModel):
    limit_name: str
    used: int
    limit: int
    blocking: bool


class QuotaPeriodStatusOut(CamelModel):
    period: QuotaPeriod
    on_exceed: QuotaOnExceed
    window_start: datetime
    window_end: datetime
    reset_at: datetime
    limits: QuotaLimitsOut
    used: QuotaUsedOut
    breaches: list[QuotaBreachOut]


class QuotaStatusOut(CamelModel):
    quotas: list[QuotaPeriodStatusOut]


def _breach_out(breach: QuotaBreach) -> QuotaBreachOut:
    return QuotaBreachOut(
        limit_name=breach.limit_name, used=breach.used, limit=breach.limit, blocking=breach.blocking
    )


@router.get("/quota", response_model=QuotaStatusOut, operation_id="getQuotaStatus", summary="配额状态")
async def get_quota_status(
    ctx: Annotated[TenantContext, Depends(require(Action.USAGE_VIEW))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> QuotaStatusOut:
    """**◐ 的显式例外**：教师也能看到租户级 limits/used——配额是租户级事实，教师被

    ``quota_exceeded`` 拦下时必须能看到"本校本月页数用了多少"才知道找谁；它是聚合值，
    不含任何按人归因的信息（``jianti_domains.billing.access.usage_visibility`` 的
    docstring 已点名这条例外）。
    """
    rows = (
        await session.execute(select(TenantQuota).where(TenantQuota.tenant_id == ctx.tenant_id))
    ).scalars().all()
    sink = SqlUsageRepository(session, ctx.tenant_id)

    items = []
    for row in rows:
        limits = QuotaLimits(
            period=row.period,
            on_exceed=row.on_exceed,
            max_input_tokens=row.max_input_tokens,
            max_output_tokens=row.max_output_tokens,
            max_pages=row.max_pages,
            max_variations=row.max_variations,
        )
        start, end = period_bounds(row.period, now())
        used = await sink.period_total(ctx.tenant_id, start, end)
        breaches = evaluate_quota(limits, used, QuotaDelta())
        items.append(
            QuotaPeriodStatusOut(
                period=row.period,
                on_exceed=row.on_exceed,
                window_start=start,
                window_end=end,
                reset_at=row.reset_at,
                limits=QuotaLimitsOut(
                    max_input_tokens=row.max_input_tokens,
                    max_output_tokens=row.max_output_tokens,
                    max_pages=row.max_pages,
                    max_variations=row.max_variations,
                ),
                used=QuotaUsedOut(
                    input_tokens=used.input_tokens,
                    output_tokens=used.output_tokens,
                    pages=used.pages,
                    variations=used.variations,
                ),
                breaches=[_breach_out(b) for b in breaches],
            )
        )
    return QuotaStatusOut(quotas=items)
