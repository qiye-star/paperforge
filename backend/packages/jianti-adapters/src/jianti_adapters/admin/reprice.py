"""历史用量重算（07 §4.4）：改了某个 profile 的四档单价之后，把该 profile 已有的

``usage_records`` 按**当前**单价重新快照并重算 ``cost_cny``。纯粹的"计划 + 应用"两段式，
跟 ``jianti_adapters.admin.gc_objects`` 同一个形状——``build_reprice_plan`` 只读，
``apply_reprice_plan`` 才真正写库，CLI 层负责 ``--dry-run``/``--apply --yes`` 的开关。
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal
from uuid import UUID

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models.billing import ModelProfile, UsageRecord
from jianti_domains.billing.cost import calculate_cost
from jianti_domains.model_calls import ModelPrices, TokenUsage


@dataclass(frozen=True, slots=True)
class RepriceRowPlan:
    id: UUID
    old_cost_cny: Decimal | None
    new_cost_cny: Decimal | None


@dataclass(frozen=True, slots=True)
class RepricePlan:
    profile_id: UUID
    row_count: int
    old_total: Decimal
    new_total: Decimal
    prices: ModelPrices
    rows: tuple[RepriceRowPlan, ...]
    #: 非 None 时 ``apply_reprice_plan`` 拒绝执行——同 ``GcPlan.aborted_reason`` 的形状。
    aborted_reason: str | None


def _profile_prices(profile: ModelProfile) -> ModelPrices:
    return ModelPrices(
        input_per_million=profile.input_price_per_million,
        output_per_million=profile.output_price_per_million,
        cached_input_per_million=profile.cached_input_price_per_million,
        cached_output_per_million=profile.cached_output_price_per_million,
    )


async def build_reprice_plan(
    session: AsyncSession,
    profile_id: UUID,
    *,
    window: tuple[datetime | None, datetime | None],
    max_rows: int,
) -> RepricePlan:
    """只读：查出这条 profile 当前单价下，窗口内每一行 ``usage_records`` 重算后的

    新成本，与旧值对比。``window`` 两端任一为 ``None`` 表示那一端不设界（见
    ``jianti_domains.billing.periods.reprice_window``）。
    """
    profile = await session.get(ModelProfile, profile_id)
    if profile is None:
        return RepricePlan(
            profile_id=profile_id,
            row_count=0,
            old_total=Decimal(0),
            new_total=Decimal(0),
            prices=ModelPrices(),
            rows=(),
            aborted_reason="model_profiles 里找不到这个 id",
        )

    prices = _profile_prices(profile)
    start, end = window
    filters = [UsageRecord.model_profile_id == profile_id]
    if start is not None:
        filters.append(UsageRecord.created_at >= start)
    if end is not None:
        filters.append(UsageRecord.created_at < end)

    count_stmt = select(func.count()).select_from(UsageRecord).where(*filters)
    row_count = (await session.execute(count_stmt)).scalar_one()
    if row_count > max_rows:
        return RepricePlan(
            profile_id=profile_id,
            row_count=row_count,
            old_total=Decimal(0),
            new_total=Decimal(0),
            prices=prices,
            rows=(),
            aborted_reason=f"命中 {row_count} 行，超过 --max-rows={max_rows}，已中止",
        )

    stmt = select(UsageRecord).where(*filters)
    usage_rows = (await session.execute(stmt)).scalars().all()

    row_plans: list[RepriceRowPlan] = []
    old_total = Decimal(0)
    new_total = Decimal(0)
    for row in usage_rows:
        usage = TokenUsage(
            input_tokens=row.input_tokens,
            output_tokens=row.output_tokens,
            cached_input_tokens=row.cached_input_tokens,
            cached_output_tokens=row.cached_output_tokens,
        )
        new_cost = calculate_cost(usage, prices)
        if row.cost_cny is not None:
            old_total += row.cost_cny
        if new_cost is not None:
            new_total += new_cost
        row_plans.append(RepriceRowPlan(id=row.id, old_cost_cny=row.cost_cny, new_cost_cny=new_cost))

    return RepricePlan(
        profile_id=profile_id,
        row_count=row_count,
        old_total=old_total,
        new_total=new_total,
        prices=prices,
        rows=tuple(row_plans),
        aborted_reason=None,
    )


async def apply_reprice_plan(session: AsyncSession, plan: RepricePlan) -> int:
    """把计划里算好的新单价/新成本写回每一行。调用方保证 ``plan.aborted_reason is None``

    ——``build_reprice_plan`` 中止时 ``rows`` 恒为空，这里即便被误调也不会改动任何东西。
    """
    changed = 0
    for row_plan in plan.rows:
        row = await session.get(UsageRecord, row_plan.id)
        if row is None:
            # 计划和应用之间这一行被删了——保守起见仍判断一次，即便当前没有任何删除路径会触发它。
            continue
        row.input_price_per_million = plan.prices.input_per_million
        row.output_price_per_million = plan.prices.output_per_million
        row.cached_input_price_per_million = plan.prices.cached_input_per_million
        row.cached_output_price_per_million = plan.prices.cached_output_per_million
        row.cost_cny = row_plan.new_cost_cny
        changed += 1
    return changed
