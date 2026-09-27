"""``/usage``：用量明细、按模型聚合的月度汇总、配额状态。全部挂

``require(Action.USAGE_VIEW)``；教师是 ``◐``（仅自己），校管/运营是 ``●``——细粒度过滤
落在 ``jianti_domains.billing.access.usage_visibility()``。``GET /usage/quota`` 是这条
◐ 规则的显式例外：配额是租户级事实，教师被 ``quota_exceeded`` 拦下时必须能看到"本校本月
页数用了多少"才知道找谁，见该函数的说明。
"""

from __future__ import annotations

from datetime import UTC, datetime
from decimal import Decimal
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.attributes import InstrumentedAttribute

from jianti_adapters.db.models.billing import ModelProfile, TenantQuota, UsageRecord
from jianti_adapters.db.models.identity import User
from jianti_adapters.models.registry import visible_profiles
from jianti_adapters.models.repository import SqlUsageRepository
from jianti_api.deps import get_session, require
from jianti_api.pagination import Page, PageParams, Pagination, SortKey, parse_sort
from jianti_api.schemas import CamelModel
from jianti_core.time import now
from jianti_core.types import TenantContext
from jianti_domains.billing.access import ProfileOwnership, can_view_profile, usage_visibility
from jianti_domains.billing.periods import BILLING_TZ, month_bounds, parse_month, period_bounds
from jianti_domains.billing.quota import (
    QuotaBreach,
    QuotaDelta,
    QuotaLimits,
    QuotaOnExceed,
    QuotaPeriod,
    evaluate_quota,
)
from jianti_domains.billing.usage_summary import (
    ProfileLabel,
    ProfileUsage,
    UsageRow,
    UsageTotals,
    summarize_usage,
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
    #: 配置已删除时为 null（docs/rebuild/10c §2.3）。不带文档名：文档只属于上传它的教师。
    profile_display_name: str | None = None
    user_display_name: str | None = None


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

    stmt = (
        select(UsageRecord, ModelProfile.display_name, User.display_name)
        .outerjoin(ModelProfile, ModelProfile.id == UsageRecord.model_profile_id)
        .outerjoin(User, User.id == UsageRecord.user_id)
        .where(*filters)
    )
    for key in sort_keys:
        column = _SORT_COLUMNS[key.field]
        stmt = stmt.order_by(column.desc() if key.descending else column.asc())
    stmt = stmt.offset((params.page - 1) * params.page_size).limit(params.page_size)
    rows = (await session.execute(stmt)).all()

    return Page[UsageRecordOut](
        items=[
            UsageRecordOut.model_validate(record).model_copy(
                update={"profile_display_name": profile_name, "user_display_name": user_name}
            )
            for record, profile_name, user_name in rows
        ],
        pagination=Pagination.build(params, total=total),
    )


class UsageProfileSummaryOut(CamelModel):
    #: 存在的 profile 是它的 UUID 字符串；已删除的 profile 归入
    #: ``deleted:{provider}:{model}`` 桶（14 §2.4，不丢数据）。
    profile_key: str
    #: 配置已删除时为 null（``deleted`` 为 true）。
    display_name: str | None
    deleted: bool
    provider: str
    model: str
    input_tokens: int
    output_tokens: int
    cached_input_tokens: int
    cached_output_tokens: int
    total_tokens: int
    call_count: int
    cost_cny: float | None
    #: 按 ``(文档, 页码)`` 对识题记录去重的页数（docs/rebuild/10c §2.3，口径照搬旧系统）。
    processed_pages: int
    priced_pages: int
    page_cost_cny: float
    average_cost_per_page: float | None
    today_tokens: int
    today_cost_cny: float | None


class UsageTotalsOut(CamelModel):
    input_tokens: int
    output_tokens: int
    cached_input_tokens: int
    cached_output_tokens: int
    total_tokens: int
    call_count: int
    cost_cny: float | None
    processed_pages: int
    priced_pages: int
    average_cost_per_page: float | None
    today_tokens: int
    today_cost_cny: float | None


class UsageDayPointOut(CamelModel):
    profile_key: str
    tokens: int
    cost_cny: float | None
    call_count: int


class UsageDayOut(CamelModel):
    #: ``YYYY-MM-DD``，北京时间。
    date: str
    items: list[UsageDayPointOut]


class UsageSummaryOut(CamelModel):
    month: str
    #: 今天（北京时间）落在这个月里才有值，否则 null——今日数字此时恒为 0。
    today: str | None
    items: list[UsageProfileSummaryOut]
    totals: UsageTotalsOut
    daily: list[UsageDayOut]


def _money(value: Decimal | None) -> float | None:
    return float(value) if value is not None else None


def _profile_out(item: ProfileUsage) -> UsageProfileSummaryOut:
    return UsageProfileSummaryOut(
        profile_key=item.profile_key,
        display_name=item.display_name,
        deleted=item.deleted,
        provider=item.provider,
        model=item.model,
        input_tokens=item.input_tokens,
        output_tokens=item.output_tokens,
        cached_input_tokens=item.cached_input_tokens,
        cached_output_tokens=item.cached_output_tokens,
        total_tokens=item.total_tokens,
        call_count=item.call_count,
        cost_cny=_money(item.cost_cny),
        processed_pages=item.processed_pages,
        priced_pages=item.priced_pages,
        page_cost_cny=float(item.page_cost_cny),
        average_cost_per_page=_money(item.average_cost_per_page),
        today_tokens=item.today_tokens,
        today_cost_cny=_money(item.today_cost_cny),
    )


def _totals_out(totals: UsageTotals) -> UsageTotalsOut:
    return UsageTotalsOut(
        input_tokens=totals.input_tokens,
        output_tokens=totals.output_tokens,
        cached_input_tokens=totals.cached_input_tokens,
        cached_output_tokens=totals.cached_output_tokens,
        total_tokens=totals.total_tokens,
        call_count=totals.call_count,
        cost_cny=_money(totals.cost_cny),
        processed_pages=totals.processed_pages,
        priced_pages=totals.priced_pages,
        average_cost_per_page=_money(totals.average_cost_per_page),
        today_tokens=totals.today_tokens,
        today_cost_cny=_money(totals.today_cost_cny),
    )


def _aware(value: datetime) -> datetime:
    """PostgreSQL 返回带时区的时间；测试用的 SQLite 返回 naive 的（存的是 UTC）。"""
    return value if value.tzinfo is not None else value.replace(tzinfo=UTC)


def _ownership(profile: ModelProfile) -> ProfileOwnership:
    return ProfileOwnership(tenant_id=profile.tenant_id, scope=profile.scope, created_by=profile.created_by)


def _label(profile: ModelProfile) -> ProfileLabel:
    return ProfileLabel(
        id=profile.id, display_name=profile.display_name, provider=profile.provider.value, model=profile.model
    )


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

    10c 起一次返回用量页要的全部数字（按天序列、去重页数、每页成本、今日），口径集中在
    ``jianti_domains.billing.usage_summary``。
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

    records = (
        await session.execute(
            select(
                UsageRecord.model_profile_id,
                UsageRecord.provider,
                UsageRecord.model,
                UsageRecord.purpose,
                UsageRecord.document_id,
                UsageRecord.page_number,
                UsageRecord.page_count,
                UsageRecord.input_tokens,
                UsageRecord.output_tokens,
                UsageRecord.cached_input_tokens,
                UsageRecord.cached_output_tokens,
                UsageRecord.cost_cny,
                UsageRecord.created_at,
            )
            .where(*filters)
            # 固定顺序：非种子/已删除配置的汇总项按首次出现排序，前端据此分配图表颜色。
            .order_by(UsageRecord.created_at, UsageRecord.id)
        )
    ).all()
    rows = [
        UsageRow(
            model_profile_id=r.model_profile_id,
            provider=r.provider,
            model=r.model,
            purpose=UsagePurpose(r.purpose),
            document_id=r.document_id,
            page_number=r.page_number,
            page_count=r.page_count,
            input_tokens=r.input_tokens,
            output_tokens=r.output_tokens,
            cached_input_tokens=r.cached_input_tokens,
            cached_output_tokens=r.cached_output_tokens,
            cost_cny=Decimal(str(r.cost_cny)) if r.cost_cny is not None else None,
            created_at=_aware(r.created_at),
        )
        for r in records
    ]

    # 没有用量的配置也出一张卡片（旧系统同款）：只取调用者看得见、且启用中的。
    seed = [
        _label(profile)
        for profile in await visible_profiles(session, ctx.tenant_id)
        if profile.enabled and can_view_profile(ctx, _ownership(profile))
    ]
    labels = {label.id: label for label in seed}
    missing = {r.model_profile_id for r in rows if r.model_profile_id is not None} - set(labels)
    if missing:
        stmt = select(ModelProfile).where(ModelProfile.id.in_(missing))
        referenced = (await session.execute(stmt)).scalars()
        labels.update({profile.id: _label(profile) for profile in referenced})

    current = now()
    today = current.astimezone(BILLING_TZ).date() if start <= current < end else None
    summary = summarize_usage(rows, labels=labels, seed=seed, today=today)
    return UsageSummaryOut(
        month=month,
        today=today.isoformat() if today else None,
        items=[_profile_out(item) for item in summary.items],
        totals=_totals_out(summary.totals),
        daily=[
            UsageDayOut(
                date=day.day.isoformat(),
                items=[
                    UsageDayPointOut(
                        profile_key=point.profile_key,
                        tokens=point.tokens,
                        cost_cny=_money(point.cost_cny),
                        call_count=point.call_count,
                    )
                    for point in day.points
                ],
            )
            for day in summary.daily
        ],
    )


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
        (await session.execute(select(TenantQuota).where(TenantQuota.tenant_id == ctx.tenant_id)))
        .scalars()
        .all()
    )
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
