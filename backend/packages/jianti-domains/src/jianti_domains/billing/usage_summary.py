"""按模型/按天的用量汇总（docs/rebuild/10c §2.3）——逐行移植旧 ``lib/model-usage-summary.ts``。

口径（与旧系统一致，``tests/model-usage-summary.test.mjs`` 的三个用例原数照搬进单测）：

- ``total_tokens`` = 输入 + 输出 + 缓存输入 + 缓存输出
- 处理页数按 ``(document_id, 页码)`` 对 ``page_extraction`` 记录**去重**；页码为空（整卷一次识别）
  时按 ``1..page_count`` 展开。重试不重复计页，但重试的费用计入每页成本
- 每页平均成本 = 有价识题记录的费用 ÷ 有价页数；只要没有任何有价记录，费用就是 ``None`` 而不是 0
- 日期一律按 Asia/Shanghai

与旧实现的一处差别：配置已被删除的记录归入 ``deleted:{provider}:{model}`` 桶（07 已定），
不再用悬空的 profile id 当 key。纯逻辑，零 IO。
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import date, datetime
from decimal import Decimal
from uuid import UUID

from jianti_domains.billing.periods import BILLING_TZ
from jianti_domains.model_calls import UsagePurpose


@dataclass(frozen=True, slots=True)
class UsageRow:
    model_profile_id: UUID | None
    provider: str
    model: str
    purpose: UsagePurpose
    document_id: UUID | None
    page_number: int | None
    page_count: int
    input_tokens: int
    output_tokens: int
    cached_input_tokens: int
    cached_output_tokens: int
    cost_cny: Decimal | None
    created_at: datetime


@dataclass(frozen=True, slots=True)
class ProfileLabel:
    id: UUID
    display_name: str
    provider: str
    model: str


@dataclass(slots=True)
class ProfileUsage:
    profile_key: str
    display_name: str | None
    provider: str
    model: str
    deleted: bool
    input_tokens: int = 0
    output_tokens: int = 0
    cached_input_tokens: int = 0
    cached_output_tokens: int = 0
    total_tokens: int = 0
    call_count: int = 0
    cost_cny: Decimal | None = None
    processed_pages: int = 0
    priced_pages: int = 0
    page_cost_cny: Decimal = Decimal(0)
    average_cost_per_page: Decimal | None = None
    today_tokens: int = 0
    today_cost_cny: Decimal | None = None


@dataclass(frozen=True, slots=True)
class DailyPoint:
    profile_key: str
    tokens: int
    cost_cny: Decimal | None
    call_count: int


@dataclass(frozen=True, slots=True)
class UsageDay:
    day: date
    points: tuple[DailyPoint, ...]


@dataclass(frozen=True, slots=True)
class UsageTotals:
    input_tokens: int
    output_tokens: int
    cached_input_tokens: int
    cached_output_tokens: int
    total_tokens: int
    call_count: int
    cost_cny: Decimal | None
    processed_pages: int
    priced_pages: int
    average_cost_per_page: Decimal | None
    today_tokens: int
    today_cost_cny: Decimal | None


@dataclass(frozen=True, slots=True)
class UsageSummary:
    items: tuple[ProfileUsage, ...]
    daily: tuple[UsageDay, ...]
    totals: UsageTotals


@dataclass(slots=True)
class _Accumulator:
    usage: ProfileUsage
    pages: set[tuple[UUID, int]] = field(default_factory=set)
    priced: set[tuple[UUID, int]] = field(default_factory=set)


@dataclass(slots=True)
class _DayPoint:
    tokens: int = 0
    cost: Decimal = Decimal(0)
    priced_events: int = 0
    call_count: int = 0


def _add(total: Decimal | None, value: Decimal) -> Decimal:
    return value if total is None else total + value


def _pages(row: UsageRow) -> list[int]:
    if row.page_number is not None:
        return [row.page_number]
    return list(range(1, max(1, row.page_count) + 1))


def usage_day(created_at: datetime) -> date:
    return created_at.astimezone(BILLING_TZ).date()


def summarize_usage(
    rows: Iterable[UsageRow],
    *,
    labels: Mapping[UUID, ProfileLabel],
    seed: Sequence[ProfileLabel] = (),
    today: date | None = None,
) -> UsageSummary:
    """``labels`` 是用量里引用到、且仍存在的配置；``seed`` 是没有用量也要出一张卡片的配置

    （旧系统同样把教师的全部配置先放进去）。``today`` 不在本月时传 ``None``，今日数字全为 0。
    """
    accumulators: dict[str, _Accumulator] = {}
    for seeded in seed:
        accumulators[str(seeded.id)] = _Accumulator(
            ProfileUsage(str(seeded.id), seeded.display_name, seeded.provider, seeded.model, deleted=False)
        )
    daily: dict[date, dict[str, _DayPoint]] = {}

    for row in rows:
        label = labels.get(row.model_profile_id) if row.model_profile_id is not None else None
        key = str(label.id) if label else f"deleted:{row.provider}:{row.model}"
        acc = accumulators.get(key)
        if acc is None:
            acc = _Accumulator(
                ProfileUsage(
                    key,
                    label.display_name if label else None,
                    label.provider if label else row.provider,
                    label.model if label else row.model,
                    deleted=label is None,
                )
            )
            accumulators[key] = acc
        usage = acc.usage
        tokens = row.input_tokens + row.output_tokens + row.cached_input_tokens + row.cached_output_tokens
        usage.input_tokens += row.input_tokens
        usage.output_tokens += row.output_tokens
        usage.cached_input_tokens += row.cached_input_tokens
        usage.cached_output_tokens += row.cached_output_tokens
        usage.total_tokens += tokens
        usage.call_count += 1
        if row.cost_cny is not None:
            usage.cost_cny = _add(usage.cost_cny, row.cost_cny)

        if row.purpose is UsagePurpose.PAGE_EXTRACTION and row.document_id is not None:
            pages = [(row.document_id, page) for page in _pages(row)]
            acc.pages.update(pages)
            if row.cost_cny is not None:
                acc.priced.update(pages)
                usage.page_cost_cny += row.cost_cny

        day = usage_day(row.created_at)
        if day == today:
            usage.today_tokens += tokens
            if row.cost_cny is not None:
                usage.today_cost_cny = _add(usage.today_cost_cny, row.cost_cny)
        point = daily.setdefault(day, {}).setdefault(key, _DayPoint())
        point.tokens += tokens
        point.call_count += 1
        if row.cost_cny is not None:
            point.cost += row.cost_cny
            point.priced_events += 1

    items: list[ProfileUsage] = []
    for acc in accumulators.values():
        usage = acc.usage
        usage.processed_pages = len(acc.pages)
        usage.priced_pages = len(acc.priced)
        usage.average_cost_per_page = usage.page_cost_cny / usage.priced_pages if usage.priced_pages else None
        items.append(usage)

    days = tuple(
        UsageDay(
            day,
            tuple(
                DailyPoint(key, p.tokens, p.cost if p.priced_events else None, p.call_count)
                for key, p in points.items()
            ),
        )
        for day, points in sorted(daily.items())
    )
    return UsageSummary(items=tuple(items), daily=days, totals=summarize_totals(items))


def _sum_optional(values: Iterable[Decimal | None]) -> Decimal | None:
    present = [value for value in values if value is not None]
    return sum(present, Decimal(0)) if present else None


def summarize_totals(items: Sequence[ProfileUsage]) -> UsageTotals:
    """页数按模型去重后再相加（旧系统"按模型去重页面"的口径），不是跨模型再去重。"""
    priced_pages = sum(item.priced_pages for item in items)
    page_cost = sum((item.page_cost_cny for item in items), Decimal(0))
    return UsageTotals(
        input_tokens=sum(item.input_tokens for item in items),
        output_tokens=sum(item.output_tokens for item in items),
        cached_input_tokens=sum(item.cached_input_tokens for item in items),
        cached_output_tokens=sum(item.cached_output_tokens for item in items),
        total_tokens=sum(item.total_tokens for item in items),
        call_count=sum(item.call_count for item in items),
        cost_cny=_sum_optional(item.cost_cny for item in items),
        processed_pages=sum(item.processed_pages for item in items),
        priced_pages=priced_pages,
        average_cost_per_page=page_cost / priced_pages if priced_pages else None,
        today_tokens=sum(item.today_tokens for item in items),
        today_cost_cny=_sum_optional(item.today_cost_cny for item in items),
    )
