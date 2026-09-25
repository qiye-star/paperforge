"""成本计算的黄金测试。对照 `lib/model-usage.ts::calculateModelUsageCost`。

**未配价返回 ``None``，不是 0**——这样"未定价"和"免费"在报表里能区分开（07 §4.2）。
缓存价缺省时回落到对应的非缓存价。
"""

from __future__ import annotations

from decimal import Decimal

from jianti_domains.billing.cost import calculate_cost
from jianti_domains.model_calls import ModelPrices, TokenUsage


def test_completely_unpriced_returns_none_not_zero() -> None:
    usage = TokenUsage(input_tokens=1000, output_tokens=500)
    assert calculate_cost(usage, ModelPrices()) is None


def test_basic_cost_calculation() -> None:
    usage = TokenUsage(input_tokens=1_000_000, output_tokens=500_000)
    prices = ModelPrices(input_per_million=Decimal("2"), output_per_million=Decimal("8"))
    cost = calculate_cost(usage, prices)
    assert cost == Decimal("2") * 1 + Decimal("8") * Decimal("0.5")


def test_cached_price_falls_back_to_non_cached_price_when_unset() -> None:
    usage = TokenUsage(cached_input_tokens=1_000_000, cached_output_tokens=1_000_000)
    prices = ModelPrices(input_per_million=Decimal("3"), output_per_million=Decimal("9"))
    cost = calculate_cost(usage, prices)
    assert cost == Decimal("3") + Decimal("9")


def test_cached_price_override_is_honored_when_set() -> None:
    usage = TokenUsage(cached_input_tokens=1_000_000)
    prices = ModelPrices(
        input_per_million=Decimal("3"),
        cached_input_per_million=Decimal("1"),  # 独立于 input_per_million
    )
    cost = calculate_cost(usage, prices)
    assert cost == Decimal("1")


def test_only_one_price_tier_configured_still_produces_a_number() -> None:
    """只配了一档价格也算"定过价"——不是 has_pricing 判定要求全部四档都配。"""
    usage = TokenUsage(input_tokens=1_000_000, output_tokens=1_000_000)
    prices = ModelPrices(input_per_million=Decimal("5"))  # 只配了输入价
    cost = calculate_cost(usage, prices)
    assert cost == Decimal("5")  # 输出部分按 0 计（不是 None）


def test_zero_usage_with_pricing_configured_returns_zero_not_none() -> None:
    prices = ModelPrices(input_per_million=Decimal("5"))
    assert calculate_cost(TokenUsage(), prices) == Decimal(0)


def test_only_cached_price_configured_counts_as_priced() -> None:
    """``has_pricing`` 的四个判定分支里，只有缓存价那两个也要单独覆盖到。"""
    usage = TokenUsage(cached_input_tokens=1_000_000)
    prices = ModelPrices(cached_input_per_million=Decimal("4"))
    assert calculate_cost(usage, prices) == Decimal("4")
