"""配额规则的黄金测试。覆盖裁决 (e)：四上限 × NULL 无限 × 两种判定式 × block/warn。

07 §5.2 原片段的三处 bug 都要在这里被"如果没修就会红"的方式钉住：假定单行、只查
``max_pages``、``on_exceed='warn'`` 在算用量前短路。
"""

from __future__ import annotations

from jianti_domains.billing.quota import (
    QuotaDelta,
    QuotaLimits,
    QuotaOnExceed,
    QuotaPeriod,
    QuotaUsage,
    evaluate_quota,
)


def _limits(
    *,
    period: QuotaPeriod = QuotaPeriod.MONTH,
    on_exceed: QuotaOnExceed = QuotaOnExceed.BLOCK,
    max_input_tokens: int | None = None,
    max_output_tokens: int | None = None,
    max_pages: int | None = None,
    max_variations: int | None = None,
) -> QuotaLimits:
    return QuotaLimits(
        period=period,
        on_exceed=on_exceed,
        max_input_tokens=max_input_tokens,
        max_output_tokens=max_output_tokens,
        max_pages=max_pages,
        max_variations=max_variations,
    )


def test_none_limit_means_unlimited_not_zero() -> None:
    """四档上限全部为 None——即便用量很大，也不该有任何突破。"""
    limits = _limits()
    used = QuotaUsage(input_tokens=999_999, output_tokens=999_999, pages=999, variations=999)
    breaches = evaluate_quota(limits, used, QuotaDelta(pages=100, variations=100))
    assert breaches == ()


def test_pages_uses_predictive_used_plus_delta_over_limit() -> None:
    """页数可预估：``used + delta > limit`` 才突破，不是 ``used >= limit``。"""
    limits = _limits(max_pages=100)
    # 已用 95，这次预估再处理 5 页 -> 100，不大于 100，不突破。
    assert evaluate_quota(limits, QuotaUsage(pages=95), QuotaDelta(pages=5)) == ()
    # 再多 1 页就突破。
    breaches = evaluate_quota(limits, QuotaUsage(pages=95), QuotaDelta(pages=6))
    assert len(breaches) == 1
    assert breaches[0].limit_name == "max_pages"
    assert breaches[0].used == 101
    assert breaches[0].limit == 100


def test_variations_uses_predictive_used_plus_delta_over_limit() -> None:
    limits = _limits(max_variations=10)
    assert evaluate_quota(limits, QuotaUsage(variations=9), QuotaDelta(variations=1)) == ()
    breaches = evaluate_quota(limits, QuotaUsage(variations=9), QuotaDelta(variations=2))
    assert len(breaches) == 1
    assert breaches[0].limit_name == "max_variations"


def test_tokens_use_used_greater_or_equal_limit_not_predictive() -> None:
    """token 数调用前不可知：判定式退化为"额度用光就不许开新调用"——已用等于上限本身

    就该突破（不像页数那样还要加上这次的预估增量）。
    """
    limits = _limits(max_input_tokens=1000)
    assert evaluate_quota(limits, QuotaUsage(input_tokens=999), QuotaDelta()) == ()
    breaches = evaluate_quota(limits, QuotaUsage(input_tokens=1000), QuotaDelta())
    assert len(breaches) == 1
    assert breaches[0].limit_name == "max_input_tokens"


def test_output_tokens_checked_independently_of_input_tokens() -> None:
    limits = _limits(max_input_tokens=1000, max_output_tokens=500)
    breaches = evaluate_quota(limits, QuotaUsage(input_tokens=10, output_tokens=500), QuotaDelta())
    assert len(breaches) == 1
    assert breaches[0].limit_name == "max_output_tokens"


def test_all_four_limits_can_breach_simultaneously() -> None:
    limits = _limits(max_input_tokens=100, max_output_tokens=100, max_pages=10, max_variations=5)
    used = QuotaUsage(input_tokens=100, output_tokens=100, pages=10, variations=5)
    breaches = evaluate_quota(limits, used, QuotaDelta(pages=1, variations=1))
    names = {b.limit_name for b in breaches}
    assert names == {"max_input_tokens", "max_output_tokens", "max_pages", "max_variations"}


def test_warn_mode_still_reports_breaches_not_silently_skipped() -> None:
    """这是 07 §5.2 原片段的那个 bug：``on_exceed == "warn"`` 绝不能在算用量之前短路

    直接返回——那样 warn 模式永远不知道自己超了。``evaluate_quota`` 本身不做"要不要抛
    异常"的决定（那是调用方 ``ensure_quota`` 综合多行结果的事），但必须**如实报告**
    这一行确实突破了，``blocking=False`` 让调用方知道"记录但别拦截"。
    """
    limits = _limits(max_pages=10, on_exceed=QuotaOnExceed.WARN)
    breaches = evaluate_quota(limits, QuotaUsage(pages=10), QuotaDelta(pages=1))
    assert len(breaches) == 1
    assert breaches[0].blocking is False


def test_block_mode_marks_breaches_as_blocking() -> None:
    limits = _limits(max_pages=10, on_exceed=QuotaOnExceed.BLOCK)
    breaches = evaluate_quota(limits, QuotaUsage(pages=10), QuotaDelta(pages=1))
    assert len(breaches) == 1
    assert breaches[0].blocking is True


def test_no_breach_when_exactly_at_the_predictive_boundary() -> None:
    """``used + delta > limit`` 是严格大于——恰好等于上限不突破，页数还剩最后一页可用。"""
    limits = _limits(max_pages=10)
    assert evaluate_quota(limits, QuotaUsage(pages=9), QuotaDelta(pages=1)) == ()


def test_day_and_month_rows_are_independent_quota_limits_objects() -> None:
    """``UNIQUE(tenant_id, period)`` 允许同一租户同时有 day 与 month 两行——

    ``evaluate_quota`` 按每一行独立检查，调用方（``ensure_quota``）负责对两行都调用一次
    再合并结果，本测试确认两行各自的 ``period`` 字段被原样带到 breach 里，不会被混淆。
    """
    day_limits = _limits(period=QuotaPeriod.DAY, max_pages=50)
    month_limits = _limits(period=QuotaPeriod.MONTH, max_pages=1000)
    day_breach = evaluate_quota(day_limits, QuotaUsage(pages=50), QuotaDelta(pages=1))
    month_breach = evaluate_quota(month_limits, QuotaUsage(pages=50), QuotaDelta(pages=1))
    assert day_breach[0].period is QuotaPeriod.DAY
    assert month_breach == ()  # 月配额远没到上限
