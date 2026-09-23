"""配额规则：四档上限、两种周期、block/warn 两种超限行为。纯逻辑，零 IO——具体的

"这个租户本周期已经用了多少"由 ``jianti_adapters.models.metering`` 查库得到后传进来。

对照 docs/rebuild/07 §5，但该文档 §5.2 的 ``ensure_quota`` 示例代码与已落地的
``tenant_quotas`` 表有三处不符（见该文档执行记录），本模块按修正后的规则实现：

1. ``UNIQUE(tenant_id, period)`` 允许同一租户同时有 day 与 month 两行，两行都要检查，
   不能假定只有一行。
2. 四个上限列（``max_input_tokens``/``max_output_tokens``/``max_pages``/``max_variations``）
   都要检查，``None`` 表示无限，不是 0。
3. ``on_exceed == "warn"`` **不能在算用量之前短路返回**——那样 warn 模式永远不知道自己
   超了、也就永远告不了警。这里统一在算完用量之后再判断是否真的要抛异常。
"""

from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum


class QuotaPeriod(StrEnum):
    DAY = "day"
    MONTH = "month"


class QuotaOnExceed(StrEnum):
    BLOCK = "block"
    WARN = "warn"


@dataclass(frozen=True, slots=True)
class QuotaLimits:
    """``tenant_quotas`` 一行的四个上限列。``None`` = 无限。"""

    period: QuotaPeriod
    on_exceed: QuotaOnExceed
    max_input_tokens: int | None
    max_output_tokens: int | None
    max_pages: int | None
    max_variations: int | None


@dataclass(frozen=True, slots=True)
class QuotaUsage:
    """该配额窗口内已经产生的用量，由 ``jianti_adapters.models.metering`` 查

    ``usage_records`` 聚合得到（限定 ``scope='platform'``，见 07 §5.1）。
    """

    input_tokens: int = 0
    output_tokens: int = 0
    pages: int = 0
    variations: int = 0


@dataclass(frozen=True, slots=True)
class QuotaDelta:
    """本次调用**预估**会消耗的增量。页数/变式数在调用前就已知，可以预扣；

    token 数调用前不可知（见 ``evaluate_quota`` 的两种判定式），恒为 0。
    """

    pages: int = 0
    variations: int = 0


@dataclass(frozen=True, slots=True)
class QuotaBreach:
    """某一档上限被突破的结构化描述，直接进 ``QuotaExceededError`` 的 ``extra.breaches``

    （camel 化在响应层做，见 ``jianti_core.errors`` 的约定）。
    """

    limit_name: str  # "max_input_tokens" 等，与 QuotaLimits 的字段名一致
    period: QuotaPeriod
    used: int
    limit: int
    blocking: bool  # 来自 on_exceed='block' 的那一行；warn 行的突破仍记录但不拦截


def evaluate_quota(limits: QuotaLimits, used: QuotaUsage, delta: QuotaDelta) -> tuple[QuotaBreach, ...]:
    """检查一行配额的四档上限，返回被突破的那几档（可能是空元组）。

    两种判定式，理由见模块 docstring 与各自 docstring：

    - ``max_pages``/``max_variations``：``used + delta > limit``——可预估，调用前就知道
      要处理几页/生成几题。
    - ``max_input_tokens``/``max_output_tokens``：``used >= limit``——token 数调用前
      不可知，语义退化为"额度已经用光就不许开新调用"，不做预估式的"这次会不会超"判断。

    ``blocking`` 字段取自这一行的 ``on_exceed``：这个函数本身不决定"是否要抛异常"——
    那是调用方（``jianti_adapters.models.metering.ensure_quota``）综合多行结果之后的事，
    这里只负责如实报告"这一行的这几档超没超"。
    """
    blocking = limits.on_exceed is QuotaOnExceed.BLOCK
    breaches: list[QuotaBreach] = []

    if limits.max_pages is not None and used.pages + delta.pages > limits.max_pages:
        breaches.append(
            QuotaBreach("max_pages", limits.period, used.pages + delta.pages, limits.max_pages, blocking)
        )
    if limits.max_variations is not None and used.variations + delta.variations > limits.max_variations:
        breaches.append(
            QuotaBreach(
                "max_variations",
                limits.period,
                used.variations + delta.variations,
                limits.max_variations,
                blocking,
            )
        )
    if limits.max_input_tokens is not None and used.input_tokens >= limits.max_input_tokens:
        breaches.append(
            QuotaBreach(
                "max_input_tokens", limits.period, used.input_tokens, limits.max_input_tokens, blocking
            )
        )
    if limits.max_output_tokens is not None and used.output_tokens >= limits.max_output_tokens:
        breaches.append(
            QuotaBreach(
                "max_output_tokens", limits.period, used.output_tokens, limits.max_output_tokens, blocking
            )
        )
    return tuple(breaches)
