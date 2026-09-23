"""用量窗口：半开区间 ``[start, end)``，月/日边界按 **Asia/Shanghai** 计算。

来自 `docs/rebuild/04` §3.1 的 R4 移交行（`app/api/model-usage/route.ts:52` 判给 07，
但 07 自己的验收清单原先漏收，已在该文档的执行记录里补上）。**全系统只此一处**算月/日
窗口——``jianti_adapters.models.metering`` 的配额检查与 ``jianti_adapters.admin.reprice``
的历史重算都只从这里取窗口，不第二处自己拿 ``datetime`` 现算。

## 为什么是固定 ``+08:00``，不是 ``ZoneInfo("Asia/Shanghai")``

实测本开发机 ``ZoneInfo("Asia/Shanghai")`` 直接抛 ``ZoneInfoNotFoundError``（Windows
没有系统级 IANA 时区数据库，``tzdata`` 包也不在依赖里）。用 ``ZoneInfo`` 就必须给
``jianti-core``/``jianti-domains`` 加 ``tzdata`` 依赖，还会造成"CI 有 tzdata 是绿的、
这台开发机没有就是红的"这类最难排查的平台差异。中国自 1991 年起全境无夏令时，固定
``+08:00`` 与 IANA 的 ``Asia/Shanghai`` 规则在本系统全部会用到的取值域（2026 年起）内
逐秒相等——换来的是不引入 ``tzdata``、跨平台逐位一致。

## 实现陷阱（给调用方，不是给这个文件本身）

这个模块不产生"现在几点"，``at``/``from_date``/``to_date`` 全部由调用方传入——纯函数
不该自己去问时钟，那样每次调用结果都不同就没法测。真正调用 ``jianti_core.time.now()``
的是 ``jianti_adapters.models.metering.ensure_quota`` 这类 adapters 层代码，那里
``tests/unit/test_time_source.py`` 用 AST 拦截**任何属性调用形式**的 ``.now()``/
``.utcnow()``，调用点只能写 ``now().astimezone(BILLING_TZ)``（``now`` 是从
``jianti_core.time`` import 的裸函数，AST 上是 ``ast.Name`` 调用，不会被那条扫描命中），
**绝不能**写 ``datetime.now(BILLING_TZ)``（那是 ``ast.Attribute`` 调用，会被判红）。
"""

from __future__ import annotations

from datetime import UTC, date, datetime, timedelta, timezone
from typing import Final

from jianti_core.errors import ValidationError
from jianti_domains.billing.quota import QuotaPeriod

#: 见模块 docstring"为什么是固定 +08:00"一节。
BILLING_TZ: Final[timezone] = timezone(timedelta(hours=8), "Asia/Shanghai")


def month_bounds(year: int, month: int) -> tuple[datetime, datetime]:
    """某个 Asia/Shanghai 日历月的半开区间 ``[start, end)``，两端都是 tz-aware 的 UTC

    ``datetime``（时区换算发生在这里，调用方与数据库列两端都不需要再关心时区）。
    """
    start_local = datetime(year, month, 1, tzinfo=BILLING_TZ)
    if month == 12:
        end_local = datetime(year + 1, 1, 1, tzinfo=BILLING_TZ)
    else:
        end_local = datetime(year, month + 1, 1, tzinfo=BILLING_TZ)
    return start_local.astimezone(UTC), end_local.astimezone(UTC)


def day_bounds(day: date) -> tuple[datetime, datetime]:
    """某个 Asia/Shanghai 日历日的半开区间 ``[start, end)``，同样两端返回 UTC。"""
    start_local = datetime(day.year, day.month, day.day, tzinfo=BILLING_TZ)
    end_local = start_local + timedelta(days=1)
    return start_local.astimezone(UTC), end_local.astimezone(UTC)


def period_bounds(period: QuotaPeriod, at: datetime) -> tuple[datetime, datetime]:
    """``at`` 落在哪个周期窗口里，就返回那个窗口的 ``[start, end)``。``at`` 必须是

    tz-aware（通常直接传 ``now()`` 的结果）；换算到 Asia/Shanghai 之后取日期部分决定
    落在哪一天/哪一月——一个 UTC 时刻换算到 Shanghai 可能已经跨到下一天，这正是
    R4 要求"月份边界必须按 Asia/Shanghai 算，不是 UTC"这条规则要防的偏差。
    """
    local = at.astimezone(BILLING_TZ)
    if period is QuotaPeriod.DAY:
        return day_bounds(local.date())
    return month_bounds(local.year, local.month)


def parse_month(raw: str) -> tuple[int, int]:
    """把 ``"YYYY-MM"`` 解析成 ``(year, month)``。非法输入抛 ``ValidationError``（422），

    不是裸 ``ValueError``——这是用户可控的查询参数，要走类型化异常这条统一路径。
    """
    parts = raw.split("-")
    if len(parts) != 2 or not all(part.isdigit() for part in parts):
        raise ValidationError("月份参数格式不正确，应为 YYYY-MM", month=raw)
    year_str, month_str = parts
    year, month = int(year_str), int(month_str)
    if not (1 <= month <= 12):
        raise ValidationError("月份参数格式不正确，应为 YYYY-MM", month=raw)
    return year, month


def reprice_window(from_date: str | None, to_date: str | None) -> tuple[datetime | None, datetime | None]:
    """``jianti-admin reprice`` 的 ``--from``/``--to``（``YYYY-MM-DD``）解析成一个

    半开区间的两端；任一端不传就是那一端不设界。两端都按 Asia/Shanghai 的日历日边界算：
    ``--from 2026-01-01`` 是该日的**开始**（"上海时间 1 月 1 日 00:00 及之后"，不是
    UTC 当天）；``--to 2026-01-01`` 是该日的**结束**（覆盖到当天结束，含当天）——两个
    参数都取"这一天"的直觉边界，所以 ``--from 2026-01-01 --to 2026-01-01`` 覆盖的是
    完整的这一天，不是零天。
    """
    start = None
    if from_date is not None:
        start, _ = day_bounds(_parse_date(from_date, label="--from"))
    end = None
    if to_date is not None:
        _, end = day_bounds(_parse_date(to_date, label="--to"))
    return start, end


def _parse_date(raw: str, *, label: str) -> date:
    try:
        return date.fromisoformat(raw)
    except ValueError as exc:
        raise ValidationError(f"{label} 参数格式不正确，应为 YYYY-MM-DD", value=raw) from exc
