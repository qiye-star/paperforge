"""Token 用量归一化的黄金测试。对照 `lib/model-usage.ts::extractModelTokenUsage`。

覆盖 07 §4.1 的两种缓存语义：**缓存 token 含在总数内**（要从总数里减掉再单独计价）与
**单独上报**（要加到结果里）。三家协议各自的字段别名探测顺序也逐一验证。
"""

from __future__ import annotations

from jianti_domains.billing.usage import extract_token_usage
from jianti_domains.model_calls import ModelProtocol, TokenUsage


def test_no_usage_field_returns_all_zero() -> None:
    usage = extract_token_usage(ModelProtocol.OPENAI_CHAT_COMPLETIONS, {"choices": []})
    assert usage == TokenUsage()
    assert usage.is_empty


def test_non_object_payload_returns_all_zero() -> None:
    assert extract_token_usage(ModelProtocol.ANTHROPIC_MESSAGES, None) == TokenUsage()
    assert extract_token_usage(ModelProtocol.ANTHROPIC_MESSAGES, "not an object") == TokenUsage()


# ── Anthropic：缓存输出含在 output_tokens 总数内，缓存输入单独上报 ────────


def test_anthropic_cache_creation_tokens_add_to_cached_output() -> None:
    payload = {
        "usage": {
            "input_tokens": 100,
            "output_tokens": 50,
            "cache_creation_input_tokens": 20,
            "cache_read_input_tokens": 30,
        }
    }
    usage = extract_token_usage(ModelProtocol.ANTHROPIC_MESSAGES, payload)
    assert usage.input_tokens == 100
    assert usage.output_tokens == 50  # 没有报告"含在总数内"的缓存输出，原样保留
    assert usage.cached_input_tokens == 30  # 单独上报
    assert usage.cached_output_tokens == 20  # cache_creation 直接计入缓存输出


def test_anthropic_reported_cached_output_included_in_total_is_subtracted() -> None:
    payload = {
        "usage": {
            "input_tokens": 100,
            "output_tokens": 50,
            "cache_read_output_tokens": 10,  # 含在 output_tokens=50 的总数里
        }
    }
    usage = extract_token_usage(ModelProtocol.ANTHROPIC_MESSAGES, payload)
    assert usage.output_tokens == 40  # 50 - 10
    assert usage.cached_output_tokens == 10


def test_anthropic_clamps_reported_cached_to_total_when_total_is_smaller() -> None:
    """保护性钳制：上报的缓存数不能超过总数（``min(total, reported)``）。"""
    payload = {"usage": {"output_tokens": 5, "cache_read_output_tokens": 999}}
    usage = extract_token_usage(ModelProtocol.ANTHROPIC_MESSAGES, payload)
    assert usage.output_tokens == 0  # max(0, 5 - 5)
    assert usage.cached_output_tokens == 5  # min(999, 5)


# ── OpenAI 系（Chat Completions / Responses 共享同一套字段探测逻辑）───────


def test_openai_style_cached_tokens_included_in_total_via_details() -> None:
    """OpenAI 的 ``input_tokens_details.cached_tokens`` 语义：含在 input_tokens 总数内。"""
    payload = {
        "usage": {
            "input_tokens": 1000,
            "output_tokens": 200,
            "input_tokens_details": {"cached_tokens": 300},
        }
    }
    usage = extract_token_usage(ModelProtocol.OPENAI_RESPONSES, payload)
    assert usage.input_tokens == 700  # 1000 - 300
    assert usage.cached_input_tokens == 300


def test_prompt_tokens_alias_for_chat_completions() -> None:
    payload = {"usage": {"prompt_tokens": 500, "completion_tokens": 100}}
    usage = extract_token_usage(ModelProtocol.OPENAI_CHAT_COMPLETIONS, payload)
    assert usage.input_tokens == 500
    assert usage.output_tokens == 100


def test_prompt_cache_hit_tokens_alias() -> None:
    """一些兼容网关用 ``prompt_cache_hit_tokens`` 而不是 details 子对象上报。"""
    payload = {"usage": {"prompt_tokens": 1000, "prompt_cache_hit_tokens": 400}}
    usage = extract_token_usage(ModelProtocol.OPENAI_CHAT_COMPLETIONS, payload)
    assert usage.input_tokens == 600
    assert usage.cached_input_tokens == 400


def test_cache_read_input_tokens_reported_separately_not_subtracted() -> None:
    """"单独上报"语义：不含在 input_tokens 总数内，只加不减。"""
    payload = {"usage": {"input_tokens": 1000, "cache_read_input_tokens": 250}}
    usage = extract_token_usage(ModelProtocol.OPENAI_RESPONSES, payload)
    assert usage.input_tokens == 1000  # 未被扣减
    assert usage.cached_input_tokens == 250


def test_cache_write_output_tokens_alias_chain() -> None:
    payload = {"usage": {"output_tokens": 100, "cache_write_output_tokens": 40}}
    usage = extract_token_usage(ModelProtocol.OPENAI_CHAT_COMPLETIONS, payload)
    assert usage.output_tokens == 100
    assert usage.cached_output_tokens == 40


def test_cache_creation_input_tokens_also_counts_as_cached_output_for_openai_style() -> None:
    """旧实现把非 Anthropic 协议的 ``cache_creation_input_tokens`` 也算进

    ``separateCachedOutputTokens`` 的别名链——某些兼容网关会在 Chat Completions 形状的
    响应里塞这个字段。
    """
    payload = {"usage": {"output_tokens": 50, "cache_creation_input_tokens": 15}}
    usage = extract_token_usage(ModelProtocol.OPENAI_CHAT_COMPLETIONS, payload)
    assert usage.cached_output_tokens == 15


def test_cache_object_read_write_aliases() -> None:
    """``cache: {read, write}`` 形状（旧实现探测的最后一层别名）。"""
    payload = {
        "usage": {
            "input_tokens": 100,
            "output_tokens": 100,
            "cache": {"read": 10, "write": 5},
        }
    }
    usage = extract_token_usage(ModelProtocol.OPENAI_RESPONSES, payload)
    assert usage.cached_input_tokens == 10
    assert usage.cached_output_tokens == 5


def test_negative_or_non_numeric_values_clamp_to_zero() -> None:
    payload = {"usage": {"input_tokens": -5, "output_tokens": "not-a-number"}}
    usage = extract_token_usage(ModelProtocol.OPENAI_CHAT_COMPLETIONS, payload)
    assert usage.input_tokens == 0
    assert usage.output_tokens == 0


def test_float_token_counts_are_truncated_not_rounded() -> None:
    payload = {"usage": {"input_tokens": 10.9, "output_tokens": 5.1}}
    usage = extract_token_usage(ModelProtocol.OPENAI_CHAT_COMPLETIONS, payload)
    assert usage.input_tokens == 10
    assert usage.output_tokens == 5
