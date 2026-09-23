"""``jianti-admin reprice`` 的历史用量重算——07 §4.4 / §7 验收要点：改价后重算

``usage_records`` 的四档单价快照与 ``cost_cny``；未定价时重算结果是 ``None`` 不是 0；
``--from``/``--to`` 窗口只影响窗口内的行；``--max-rows`` 命中时整体中止、不写任何行。

只测 ``jianti_adapters.admin.reprice`` 的两个纯函数（``build_reprice_plan`` /
``apply_reprice_plan``），不测 CLI 层的 ``_run_reprice``——那两个函数直接接受调用方
传入的 session，跟 ``SqlQuotaRepository``/``SqlUsageRepository`` 一样可以直接用
``db_session`` 驱动，不需要 ``test_quota_enforcement.py`` 里 CONNECTION_TEST 那条
测试为了绕开独立 ``session_scope()`` 才不得不做的跨连接可见性处理。
"""

from __future__ import annotations

from datetime import UTC, datetime
from decimal import Decimal
from typing import Any
from uuid import UUID, uuid4

from jianti_adapters.admin.reprice import apply_reprice_plan, build_reprice_plan
from jianti_adapters.db.models.billing import ModelProfile, UsageRecord
from jianti_domains.model_calls import ModelProfileScope, ModelProtocol, UsagePurpose
from tests.integration._seed import SeedFactory


async def _profile(seed: SeedFactory, tenant_id: UUID, **overrides: Any) -> ModelProfile:
    defaults: dict[str, object] = {
        "tenant_id": tenant_id,
        "display_name": "测试模型",
        "provider": ModelProtocol.ANTHROPIC_MESSAGES,
        "scope": ModelProfileScope.TENANT,
        "base_url": "https://example.com/v1",
        "model": "claude",
        "input_price_per_million": Decimal("10"),
        "output_price_per_million": Decimal("30"),
        "cached_input_price_per_million": Decimal("1"),
        "cached_output_price_per_million": Decimal("3"),
    }
    defaults.update(overrides)
    obj = ModelProfile(**defaults)
    seed.session.add(obj)
    await seed.session.flush()
    return obj


async def _usage_row(
    seed: SeedFactory, tenant_id: UUID, profile_id: UUID, *, created_at: datetime, **overrides: Any
) -> UsageRecord:
    defaults: dict[str, object] = {
        "tenant_id": tenant_id,
        "model_profile_id": profile_id,
        "scope": ModelProfileScope.TENANT,
        "purpose": UsagePurpose.PAGE_EXTRACTION,
        "provider": "anthropic-messages",
        "model": "claude",
        "input_tokens": 1000,
        "output_tokens": 500,
        "cached_input_tokens": 0,
        "cached_output_tokens": 0,
        # 旧价快照：input 5/M, output 15/M → 1000*5/1e6 + 500*15/1e6 = 0.0125
        "input_price_per_million": Decimal("5"),
        "output_price_per_million": Decimal("15"),
        "cached_input_price_per_million": Decimal("1"),
        "cached_output_price_per_million": Decimal("3"),
        "cost_cny": Decimal("0.012500"),
        "created_at": created_at,
    }
    defaults.update(overrides)
    obj = UsageRecord(**defaults)
    seed.session.add(obj)
    await seed.session.flush()
    return obj


async def test_reprice_recalculates_cost_from_current_profile_prices(seed, db_session) -> None:
    bundle = await seed.bundle()
    profile = await _profile(seed, bundle.tenant.id)
    row = await _usage_row(seed, bundle.tenant.id, profile.id, created_at=datetime(2026, 1, 15, tzinfo=UTC))

    plan = await build_reprice_plan(db_session, profile.id, window=(None, None), max_rows=100_000)

    assert plan.aborted_reason is None
    assert plan.row_count == 1
    assert plan.old_total == Decimal("0.0125")
    # 新价：input 10/M, output 30/M → 1000*10/1e6 + 500*30/1e6 = 0.01 + 0.015 = 0.025
    assert plan.new_total == Decimal("0.025")

    changed = await apply_reprice_plan(db_session, plan)
    await db_session.flush()

    assert changed == 1
    assert row.input_price_per_million == Decimal("10")
    assert row.output_price_per_million == Decimal("30")
    assert row.cached_input_price_per_million == Decimal("1")
    assert row.cached_output_price_per_million == Decimal("3")
    assert row.cost_cny == Decimal("0.025")


async def test_unpriced_profile_reprices_rows_to_null_cost(seed, db_session) -> None:
    """回退场景：profile 四档单价全清空（比如运营暂时下线了这条配置的计费），

    重算结果必须是 ``None``——不是 0，两者在报表里意义不同（07 §4.2）。
    """
    bundle = await seed.bundle()
    profile = await _profile(
        seed,
        bundle.tenant.id,
        input_price_per_million=None,
        output_price_per_million=None,
        cached_input_price_per_million=None,
        cached_output_price_per_million=None,
    )
    row = await _usage_row(seed, bundle.tenant.id, profile.id, created_at=datetime(2026, 1, 15, tzinfo=UTC))

    plan = await build_reprice_plan(db_session, profile.id, window=(None, None), max_rows=100_000)
    assert plan.rows[0].new_cost_cny is None
    assert plan.new_total == Decimal(0)

    await apply_reprice_plan(db_session, plan)
    await db_session.flush()

    assert row.cost_cny is None
    assert row.input_price_per_million is None


async def test_window_only_includes_rows_inside_it(seed, db_session) -> None:
    bundle = await seed.bundle()
    profile = await _profile(seed, bundle.tenant.id)
    inside = await _usage_row(
        seed, bundle.tenant.id, profile.id, created_at=datetime(2026, 1, 15, tzinfo=UTC)
    )
    await _usage_row(seed, bundle.tenant.id, profile.id, created_at=datetime(2026, 2, 15, tzinfo=UTC))

    window = (datetime(2026, 1, 1, tzinfo=UTC), datetime(2026, 2, 1, tzinfo=UTC))
    plan = await build_reprice_plan(db_session, profile.id, window=window, max_rows=100_000)

    assert plan.row_count == 1
    assert plan.rows[0].id == inside.id


async def test_max_rows_hit_aborts_and_leaves_every_row_untouched(seed, db_session) -> None:
    bundle = await seed.bundle()
    profile = await _profile(seed, bundle.tenant.id)
    await _usage_row(seed, bundle.tenant.id, profile.id, created_at=datetime(2026, 1, 15, tzinfo=UTC))
    await _usage_row(seed, bundle.tenant.id, profile.id, created_at=datetime(2026, 1, 16, tzinfo=UTC))

    plan = await build_reprice_plan(db_session, profile.id, window=(None, None), max_rows=1)

    assert plan.aborted_reason is not None
    assert plan.row_count == 2
    assert plan.rows == ()

    # 调用方即便误调 apply 也不会改动任何东西——中止时 rows 恒为空。
    changed = await apply_reprice_plan(db_session, plan)
    assert changed == 0


async def test_unknown_profile_id_aborts(db_session) -> None:
    plan = await build_reprice_plan(db_session, uuid4(), window=(None, None), max_rows=100_000)

    assert plan.aborted_reason is not None
    assert plan.row_count == 0
