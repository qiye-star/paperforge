"""可重试判定、``Retry-After`` 解析、thinking-不兼容嗅探。对照 07 §2.4/2.5 与

`lib/vision-model.ts::isRetryableProviderError`/``retryAfterMs`` 逐字段移植。
"""

from __future__ import annotations

import re
from datetime import datetime
from email.utils import parsedate_to_datetime
from typing import Final

#: 07 §2.5，逐字保留。
RETRYABLE_STATUS: Final[frozenset[int]] = frozenset({408, 409, 425, 429, 500, 502, 503, 504})

RETRYABLE_PATTERN: Final[re.Pattern[str]] = re.compile(
    r"upstream request failed|provider returned error|overload|over capacity"
    r"|busy|congest|rate.?limit|network|temporar|try again|timeout",
    re.IGNORECASE,
)

#: 07 §2.4 第二级：识别"该模型无法关闭推理"的上游错误文案。旧实现
#: ``/invalid thinking|only type=enabled|thinking mode.*required/i`` 的直接移植。
_THINKING_INCOMPATIBLE_PATTERN: Final[re.Pattern[str]] = re.compile(
    r"invalid thinking|only type=enabled|thinking mode.*required", re.IGNORECASE
)


def is_retryable(status: int, detail: str) -> bool:
    """状态码命中固定集合，或响应体文案命中已知的"临时性失败"措辞模式，两者任一即可重试。"""
    if status in RETRYABLE_STATUS:
        return True
    return bool(RETRYABLE_PATTERN.search(detail))


def thinking_incompatible(detail: str) -> bool:
    """**必须传第一次的响应体**，不是兼容重发之后的第二次——07 §2.4 第二级原文强调的

    "第一次的响应体"，重发去掉 ``response_format`` 之后网关往往换一句更泛的报错，
    thinking 的线索只在第一次里。调用顺序由 ``jianti_adapters.models.gateway`` 保证，
    这个纯函数本身不知道"第几次"，只负责判断给定的一段文案是不是这个模式。
    """
    return bool(_THINKING_INCOMPATIBLE_PATTERN.search(detail))


def parse_retry_after(value: str | None, *, now: datetime) -> int | None:
    """解析 ``Retry-After`` 响应头，同时支持**秒数**与 **HTTP 日期**两种格式（07 §2.5）。

    返回值单位是**秒**，向下取整，钳到非负——旧实现 ``retryAfterMs`` 返回毫秒是因为
    JS 的 ``setTimeout`` 吃毫秒；新系统统一用秒（``jianti_core.errors.JiantiError
    .retry_after_seconds`` 也是秒），换算只在这一处发生。

    ``now`` 由调用方传入（通常是 ``jianti_core.time.now()`` 的结果）——HTTP 日期格式的
    ``Retry-After`` 是一个绝对时间点，需要"现在"才能算出还要等多久，而这个纯函数不该
    自己去问时钟（同 ``periods.py`` 的原则）。
    """
    if not value:
        return None
    try:
        seconds = float(value)
    except ValueError:
        pass
    else:
        return max(0, int(seconds))
    try:
        parsed = parsedate_to_datetime(value)
    except (TypeError, ValueError):
        return None
    if parsed.tzinfo is None:
        # RFC 7231 的 Retry-After HTTP 日期恒带时区（通常是 GMT），但极少数网关可能吐一个
        # 没有时区信息的日期字符串；当作 UTC 处理好过整体放弃解析。
        parsed = parsed.replace(tzinfo=now.tzinfo)
    delta_seconds = (parsed - now).total_seconds()
    return max(0, int(delta_seconds))
