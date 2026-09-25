"""用量窗口的黄金测试。docs/rebuild/04 §3.1 的 R4 移交行：半开区间 + Asia/Shanghai

（不是 UTC）。这是 07 文档原验收清单漏收、后来补进去的一条（见该文档执行记录）。
"""

from __future__ import annotations

from datetime import UTC, date, datetime, timedelta

import pytest

from jianti_core.errors import ValidationError
from jianti_domains.billing.periods import (
    day_bounds,
    month_bounds,
    parse_month,
    period_bounds,
    reprice_window,
)
from jianti_domains.billing.quota import QuotaPeriod


def test_month_bounds_january_starts_at_previous_year_december_16_utc() -> None:
    """这就是"UTC 算月份差 8 小时"的反例：上海时间 1 月 1 日 00:00 是 UTC 12 月 31 日 16:00。

    如果窗口计算错误地用了裸 UTC 边界，这条断言会先红。
    """
    start, end = month_bounds(2026, 1)
    assert start == datetime(2025, 12, 31, 16, 0, tzinfo=UTC)
    assert end == datetime(2026, 1, 31, 16, 0, tzinfo=UTC)


def test_month_bounds_rolls_over_the_year() -> None:
    start, end = month_bounds(2026, 12)
    assert start == datetime(2026, 11, 30, 16, 0, tzinfo=UTC)
    assert end == datetime(2026, 12, 31, 16, 0, tzinfo=UTC)


def test_month_bounds_is_half_open_at_three_points() -> None:
    """半开区间的三个显式检查点：``end - 1微秒`` 属本月，``end`` 属下月，``start`` 属本月。"""
    start, end = month_bounds(2026, 3)
    just_before_end = end - timedelta(microseconds=1)
    assert start <= just_before_end < end
    assert start <= start < end
    assert not (start <= end < end)


def test_day_bounds_is_contained_within_its_month_bounds() -> None:
    day_start, day_end = day_bounds(date(2026, 3, 15))
    month_start, month_end = month_bounds(2026, 3)
    assert month_start <= day_start
    assert day_end <= month_end


def test_period_bounds_day_uses_shanghai_calendar_date_not_utc_date() -> None:
    """一个 UTC 时刻换算到 Shanghai 已经跨到下一天——``period_bounds`` 必须按

    Shanghai 的日历日取窗口，不是按 UTC 的日历日。
    """
    # UTC 2026-03-10 16:30 == Shanghai 2026-03-11 00:30，应落在 3 月 11 日的日窗口里。
    at = datetime(2026, 3, 10, 16, 30, tzinfo=UTC)
    start, end = period_bounds(QuotaPeriod.DAY, at)
    assert start == datetime(2026, 3, 10, 16, 0, tzinfo=UTC)  # Shanghai 3-11 00:00
    assert end == datetime(2026, 3, 11, 16, 0, tzinfo=UTC)


def test_period_bounds_month_delegates_to_month_bounds() -> None:
    at = datetime(2026, 1, 1, 0, 0, tzinfo=UTC)  # Shanghai 已经是 1 月 1 日 08:00
    start, end = period_bounds(QuotaPeriod.MONTH, at)
    assert (start, end) == month_bounds(2026, 1)


def test_parse_month_accepts_valid_format() -> None:
    assert parse_month("2026-03") == (2026, 3)


def test_parse_month_accepts_non_zero_padded_month() -> None:
    """两位数补零由 API 层的 query 参数 pattern（``^\\d{4}-\\d{2}$``）负责拒绝，

    这个纯函数本身只要求"能拆成两段、月份在 1-12 之间"，不重复做那层校验。
    """
    assert parse_month("2026-3") == (2026, 3)


@pytest.mark.parametrize("raw", ["2026-13", "2026/03", "not-a-month", "", "2026-00"])
def test_parse_month_rejects_invalid_input(raw: str) -> None:
    with pytest.raises(ValidationError) as caught:
        parse_month(raw)
    assert caught.value.code == "validation_failed"


def test_reprice_window_both_ends_unset() -> None:
    assert reprice_window(None, None) == (None, None)


def test_reprice_window_from_only() -> None:
    start, end = reprice_window("2026-01-01", None)
    assert start == datetime(2025, 12, 31, 16, 0, tzinfo=UTC)
    assert end is None


def test_reprice_window_to_only() -> None:
    """``--to 2026-01-01`` 的语义是"覆盖到 1 月 1 日整天"（含），不是"1 月 1 日之前"

    （不含）——否则 ``--from 2026-01-01 --to 2026-01-01`` 这种"就查这一天"的常见用法会
    覆盖零天。``end`` 因此是该日的**结束**（等于次日的开始），不是该日的开始。
    """
    start, end = reprice_window(None, "2026-01-01")
    assert start is None
    assert end == datetime(2026, 1, 1, 16, 0, tzinfo=UTC)  # Shanghai 1月2日 00:00


def test_reprice_window_rejects_malformed_date() -> None:
    with pytest.raises(ValidationError):
        reprice_window("2026/01/01", None)
