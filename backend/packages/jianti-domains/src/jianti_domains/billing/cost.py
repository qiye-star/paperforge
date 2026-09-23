"""成本计算。对照 `lib/model-usage.ts::calculateModelUsageCost` 逐字段移植。

四档单价（输入 / 输出 / 缓存输入 / 缓存输出），缓存价缺省时回落到对应的非缓存价。
**完全没配价格时返回 ``None`` 而不是 0**——这样"未定价"和"免费"在报表里能区分开
（07 §4.2）。

用 ``Decimal`` 不是 ``float``——理由见 ``ModelPrices``/``TokenUsage`` 的 docstring。这里
产出的是全精度 ``Decimal``，不做四舍五入；``usage_records.cost_cny`` 是 ``Numeric(12,6)``，
落库时的精度截断交给数据库列类型去做，这个纯函数不提前替它做决定。
"""

from __future__ import annotations

from decimal import Decimal

from jianti_domains.model_calls import ModelPrices, TokenUsage

_MILLION = Decimal(1_000_000)


def calculate_cost(usage: TokenUsage, prices: ModelPrices) -> Decimal | None:
    """四档 token 用量 × 对应单价，除以一百万。任意一档单价缺省时按 0 计入那一档，

    但**只有全部四档都没配置**时才整体返回 ``None``——旧实现 ``hasPricing`` 判断的
    直接移植：只要有一档配了价，就说明这条 profile 是"定过价的"，报表应该显示一个具体的
    数字（哪怕其中某几档确实是免费的 0），而不是笼统的"未定价"。
    """
    input_price = prices.input_per_million
    output_price = prices.output_per_million
    cached_input_price = (
        prices.cached_input_per_million
        if prices.cached_input_per_million is not None
        else input_price
    )
    cached_output_price = (
        prices.cached_output_per_million
        if prices.cached_output_per_million is not None
        else output_price
    )
    has_pricing = (
        input_price is not None
        or output_price is not None
        or prices.cached_input_per_million is not None
        or prices.cached_output_per_million is not None
    )
    if not has_pricing:
        return None

    total = (
        Decimal(usage.input_tokens) * (input_price if input_price is not None else Decimal(0))
        + Decimal(usage.output_tokens) * (output_price if output_price is not None else Decimal(0))
        + Decimal(usage.cached_input_tokens)
        * (cached_input_price if cached_input_price is not None else Decimal(0))
        + Decimal(usage.cached_output_tokens)
        * (cached_output_price if cached_output_price is not None else Decimal(0))
    )
    return total / _MILLION
