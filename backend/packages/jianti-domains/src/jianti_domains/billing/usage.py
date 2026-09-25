"""Token 用量归一化。对照 `lib/model-usage.ts::extractModelTokenUsage` 逐字段移植——

**照搬，不要自己重推**（07 §4.1）。各家上报 token 用量的字段名和语义都不一样，旧实现探测了
约 15 个别名。最容易出错的一点：缓存 token 有时**已包含在** input/output 总数里（要减掉再
单独计价），有时是**单独上报**的（要加上）；旧实现用 ``min(total, reported)`` 做保护性钳制，
这里照抄。
"""

from __future__ import annotations

from typing import Any

from jianti_domains.model_calls import ModelProtocol, TokenUsage


def _object_value(value: object) -> dict[str, Any] | None:
    return value if isinstance(value, dict) else None


def _first_present_across(*pairs: tuple[dict[str, Any] | None, str]) -> object:
    """旧实现里一长串跨多个对象的 ``a?.x ?? a?.y ?? b.z ?? ...`` 别名探测链的移植方式。

    JS 的 ``?.``/``??`` 在对象是 ``undefined`` 或字段缺失/为 ``null`` 时都会自然跳过，
    继续尝试链上下一个候选——包括跨越到**另一个**对象的字段。``dict.get(key, default)``
    只能在单个字典内部做"键不存在用默认值"，既不跳过"键存在但值为 None"的情形，也无法
    表达"从字典 A 的某个键找不到就换字典 B 的某个键接着找"。这个辅助函数按 ``(mapping, key)``
    顺序对——``mapping`` 允许是 ``None``（对应 JS 里 ``inputDetails?.xxx`` 那个 ``?.``）——
    逐个尝试，第一个非 ``None`` 的值即为结果，全部落空则返回 ``None``。
    """
    for mapping, key in pairs:
        if mapping is None:
            continue
        value = mapping.get(key)
        if value is not None:
            return value
    return None


def _token_number(value: object) -> int:
    """旧实现 ``tokenNumber``：转数字失败、为负、或非有限数一律钳到 0，向下取整

    （``Math.trunc``——朝零截断，不是朝负无穷取整，对负数已经被钳到 0 所以两者等价，
    但对正数小数部分必须截断不是四舍五入，``int()`` 对正 float 就是截断，语义相符）。
    """
    if isinstance(value, bool):
        return 0
    if not isinstance(value, (int, float)):
        return 0
    if value != value or value in (float("inf"), float("-inf")):  # NaN / Infinity
        return 0
    return max(0, int(value))


def extract_token_usage(protocol: ModelProtocol, payload: object) -> TokenUsage:
    """从一次响应/一帧流事件里取出归一化后的四档 token。``payload`` 是携带 ``usage``

    子字段的外层对象（响应体本身，或流事件里附带用量的那一帧），不是 ``usage`` 对象自身
    ——与旧实现 ``extractModelTokenUsage(protocol, value)`` 的调用约定一致。
    """
    result = _object_value(payload)
    usage = _object_value(result.get("usage")) if result is not None else None
    if usage is None:
        return TokenUsage()

    if protocol is ModelProtocol.ANTHROPIC_MESSAGES:
        cache_creation_tokens = _token_number(usage.get("cache_creation_input_tokens"))
        output_total = _token_number(usage.get("output_tokens"))
        reported_cached_output_tokens = _token_number(
            _first_present_across(
                (usage, "cache_read_output_tokens"), (usage, "cached_output_tokens")
            )
        )
        included_cached_output_tokens = (
            min(output_total, reported_cached_output_tokens)
            if output_total > 0
            else reported_cached_output_tokens
        )
        return TokenUsage(
            input_tokens=_token_number(usage.get("input_tokens")),
            output_tokens=max(0, output_total - included_cached_output_tokens),
            cached_input_tokens=_token_number(usage.get("cache_read_input_tokens")),
            cached_output_tokens=cache_creation_tokens + included_cached_output_tokens,
        )

    input_total = _token_number(_first_present_across((usage, "input_tokens"), (usage, "prompt_tokens")))
    output_total = _token_number(
        _first_present_across((usage, "output_tokens"), (usage, "completion_tokens"))
    )
    input_details = _object_value(
        _first_present_across((usage, "input_tokens_details"), (usage, "prompt_tokens_details"))
    )
    output_details = _object_value(
        _first_present_across((usage, "output_tokens_details"), (usage, "completion_tokens_details"))
    )
    cache_details = _object_value(usage.get("cache"))

    reported_included_cached_input_tokens = _token_number(
        _first_present_across(
            (input_details, "cached_tokens"),
            (input_details, "cache_read_tokens"),
            (input_details, "cacheReadTokens"),
            (usage, "cached_input_tokens"),
            (usage, "cached_tokens"),
            (usage, "prompt_cache_hit_tokens"),
        )
    )
    included_cached_input_tokens = (
        min(input_total, reported_included_cached_input_tokens)
        if input_total > 0
        else reported_included_cached_input_tokens
    )
    separate_cached_input_tokens = _token_number(
        _first_present_across(
            (usage, "cache_read_input_tokens"),
            (usage, "cache_read_tokens"),
            (cache_details, "read"),
            (cache_details, "input"),
        )
    )

    reported_included_cached_output_tokens = _token_number(
        _first_present_across(
            (output_details, "cached_tokens"),
            (usage, "cached_output_tokens"),
            (usage, "cache_read_output_tokens"),
            (usage, "completion_cache_hit_tokens"),
        )
    )
    included_cached_output_tokens = (
        min(output_total, reported_included_cached_output_tokens)
        if output_total > 0
        else reported_included_cached_output_tokens
    )
    separate_cached_output_tokens = _token_number(
        _first_present_across(
            (output_details, "cache_write_tokens"),
            (output_details, "cacheWriteTokens"),
            (usage, "cache_write_output_tokens"),
            (usage, "cache_write_tokens"),
            (usage, "cache_creation_input_tokens"),
            (cache_details, "write"),
            (cache_details, "output"),
        )
    )

    return TokenUsage(
        input_tokens=max(0, input_total - included_cached_input_tokens),
        output_tokens=max(0, output_total - included_cached_output_tokens),
        cached_input_tokens=included_cached_input_tokens + separate_cached_input_tokens,
        cached_output_tokens=included_cached_output_tokens + separate_cached_output_tokens,
    )
