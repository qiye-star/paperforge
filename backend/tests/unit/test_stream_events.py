"""SSE 帧解析 + 三协议流事件归一化的黄金测试。对照 `lib/model-protocols.ts` 与

`lib/vision-model.ts::sseMessages` 逐字段核对。样本按三家真实文档记录的事件格式构造
（Anthropic Messages streaming / OpenAI Responses streaming / OpenAI Chat Completions
streaming 各自公开的事件形状），覆盖：心跳注释帧、跨块 ``data:`` 多行拼接、``[DONE]``
哨兵、解析失败静默忽略。
"""

from __future__ import annotations

import pytest

from jianti_core.errors import ProviderStreamError
from jianti_domains.billing.stream_events import (
    extract_delta,
    extract_response_text,
    split_sse_frames,
)
from jianti_domains.model_calls import ModelProtocol

# ── split_sse_frames ───────────────────────────────────────────────────────


def test_splits_two_complete_events_and_returns_incomplete_tail() -> None:
    buffer = 'data: {"a":1}\n\ndata: {"a":2}\n\ndata: {"a":3'
    frames, rest = split_sse_frames(buffer)
    assert frames == ['{"a":1}', '{"a":2}']
    assert rest == 'data: {"a":3'


def test_normalizes_crlf_before_splitting() -> None:
    buffer = 'data: {"a":1}\r\n\r\ndata: {"a":2}\r\n\r\n'
    frames, rest = split_sse_frames(buffer)
    assert frames == ['{"a":1}', '{"a":2}']
    assert rest == ""


def test_multiline_data_fields_within_one_event_are_joined_with_newline() -> None:
    buffer = "data: line one\ndata: line two\n\n"
    frames, _ = split_sse_frames(buffer)
    assert frames == ["line one\nline two"]


def test_pure_comment_or_heartbeat_frame_without_data_is_dropped() -> None:
    """网关常插入的心跳注释帧（``: ping``）或纯 ``event:``/``id:`` 字段，没有

    任何 ``data:`` 行——不产出空字符串占位，直接丢弃。
    """
    buffer = ": ping\n\ndata: {\"a\":1}\n\nevent: foo\nid: 1\n\n"
    frames, rest = split_sse_frames(buffer)
    assert frames == ['{"a":1}']
    assert rest == ""


def test_empty_buffer_returns_no_frames() -> None:
    frames, rest = split_sse_frames("")
    assert frames == []
    assert rest == ""


def test_incomplete_single_chunk_becomes_rest_with_no_frames() -> None:
    frames, rest = split_sse_frames("data: partial")
    assert frames == []
    assert rest == "data: partial"


# ── extract_delta：[DONE] 哨兵 + 解析失败静默忽略 ─────────────────────────


def test_done_sentinel_produces_a_done_delta_for_any_protocol() -> None:
    for protocol in ModelProtocol:
        delta = extract_delta(protocol, "[DONE]")
        assert delta is not None
        assert delta.done is True


def test_done_sentinel_tolerates_surrounding_whitespace() -> None:
    delta = extract_delta(ModelProtocol.OPENAI_CHAT_COMPLETIONS, "  [DONE]  ")
    assert delta is not None and delta.done


def test_unparseable_json_frame_is_ignored_not_an_error() -> None:
    """07 §2.2：解析失败的单帧忽略，不当作错误——网关经常插入心跳注释帧。"""
    assert extract_delta(ModelProtocol.OPENAI_CHAT_COMPLETIONS, "not json at all") is None


def test_non_object_json_frame_is_ignored() -> None:
    assert extract_delta(ModelProtocol.OPENAI_CHAT_COMPLETIONS, "[1, 2, 3]") is None
    assert extract_delta(ModelProtocol.OPENAI_CHAT_COMPLETIONS, '"just a string"') is None


def test_top_level_provider_error_raises_regardless_of_protocol() -> None:
    frame = '{"error": {"message": "insufficient_quota", "type": "invalid_request_error"}}'
    with pytest.raises(ProviderStreamError, match="insufficient_quota"):
        extract_delta(ModelProtocol.OPENAI_CHAT_COMPLETIONS, frame)


def test_top_level_provider_error_falls_back_to_type_when_no_message() -> None:
    frame = '{"error": {"type": "overloaded_error"}}'
    with pytest.raises(ProviderStreamError, match="overloaded_error"):
        extract_delta(ModelProtocol.ANTHROPIC_MESSAGES, frame)


# ── Anthropic Messages streaming ──────────────────────────────────────────


def test_anthropic_text_delta() -> None:
    frame = '{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好"}}'
    delta = extract_delta(ModelProtocol.ANTHROPIC_MESSAGES, frame)
    assert delta is not None
    assert delta.text == "你好"
    assert delta.thinking is None
    assert delta.done is False


def test_anthropic_thinking_delta() -> None:
    frame = (
        '{"type":"content_block_delta","index":0,'
        '"delta":{"type":"thinking_delta","thinking":"让我想想"}}'
    )
    delta = extract_delta(ModelProtocol.ANTHROPIC_MESSAGES, frame)
    assert delta is not None
    assert delta.thinking == "让我想想"
    assert delta.text is None


def test_anthropic_content_block_start_and_stop_carry_no_signal() -> None:
    """协议内部记账事件（不是文本/思考/用量/结束）应该被判定为"这帧没有信号"。"""
    assert extract_delta(ModelProtocol.ANTHROPIC_MESSAGES, '{"type":"content_block_start"}') is None
    assert extract_delta(ModelProtocol.ANTHROPIC_MESSAGES, '{"type":"content_block_stop"}') is None
    assert extract_delta(ModelProtocol.ANTHROPIC_MESSAGES, '{"type":"ping"}') is None


def test_anthropic_message_delta_carries_usage_without_done() -> None:
    frame = '{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":42}}'
    delta = extract_delta(ModelProtocol.ANTHROPIC_MESSAGES, frame)
    assert delta is not None
    assert delta.done is False
    assert delta.usage is not None
    assert delta.usage.output_tokens == 42


def test_anthropic_message_delta_with_empty_usage_carries_no_signal() -> None:
    frame = '{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{}}'
    assert extract_delta(ModelProtocol.ANTHROPIC_MESSAGES, frame) is None


def test_anthropic_message_stop_is_the_done_signal_without_usage() -> None:
    """``message_stop`` 是结束帧，但**不携带**用量——用量在更早的 ``message_delta``

    帧里，两者分开是编排层（``jianti_adapters.models.gateway``）要合并的两件事。
    """
    delta = extract_delta(ModelProtocol.ANTHROPIC_MESSAGES, '{"type":"message_stop"}')
    assert delta is not None
    assert delta.done is True
    assert delta.usage is None


def test_anthropic_error_event_raises() -> None:
    frame = '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'
    with pytest.raises(ProviderStreamError, match="Overloaded"):
        extract_delta(ModelProtocol.ANTHROPIC_MESSAGES, frame)


# ── OpenAI Responses streaming ─────────────────────────────────────────────


def test_responses_text_delta() -> None:
    frame = '{"type":"response.output_text.delta","delta":"你好"}'
    delta = extract_delta(ModelProtocol.OPENAI_RESPONSES, frame)
    assert delta is not None
    assert delta.text == "你好"


def test_responses_reasoning_delta_matches_by_type_substring() -> None:
    frame = '{"type":"response.reasoning_summary_text.delta","delta":"分析中"}'
    delta = extract_delta(ModelProtocol.OPENAI_RESPONSES, frame)
    assert delta is not None
    assert delta.thinking == "分析中"


def test_responses_reasoning_delta_with_block_array_content() -> None:
    """``delta`` 有时是内容块数组而不是纯字符串——走 ``_string_from_unknown_content``。"""
    frame = '{"type":"response.thinking.delta","delta":[{"text":"第一段"},{"text":"第二段"}]}'
    delta = extract_delta(ModelProtocol.OPENAI_RESPONSES, frame)
    assert delta is not None
    assert delta.thinking == "第一段第二段"


def test_responses_output_item_added_carries_no_signal() -> None:
    assert (
        extract_delta(ModelProtocol.OPENAI_RESPONSES, '{"type":"response.output_item.added"}') is None
    )


def test_responses_completed_carries_done_and_usage_in_the_same_frame() -> None:
    """三协议里唯一一个"结束"与"用量"同帧的情形。"""
    frame = (
        '{"type":"response.completed","response":{"id":"resp_1",'
        '"usage":{"input_tokens":100,"output_tokens":50}}}'
    )
    delta = extract_delta(ModelProtocol.OPENAI_RESPONSES, frame)
    assert delta is not None
    assert delta.done is True
    assert delta.usage is not None
    assert delta.usage.input_tokens == 100
    assert delta.usage.output_tokens == 50


def test_responses_completed_without_usage_still_signals_done() -> None:
    frame = '{"type":"response.completed","response":{"id":"resp_1"}}'
    delta = extract_delta(ModelProtocol.OPENAI_RESPONSES, frame)
    assert delta is not None
    assert delta.done is True
    assert delta.usage is None


def test_responses_failed_raises_from_nested_response_error() -> None:
    frame = '{"type":"response.failed","response":{"error":{"message":"rate limited"}}}'
    with pytest.raises(ProviderStreamError, match="rate limited"):
        extract_delta(ModelProtocol.OPENAI_RESPONSES, frame)


def test_responses_error_type_falls_back_to_top_level_error() -> None:
    frame = '{"type":"error","response":{},"error":{"message":"boom"}}'
    with pytest.raises(ProviderStreamError, match="boom"):
        extract_delta(ModelProtocol.OPENAI_RESPONSES, frame)


# ── OpenAI Chat Completions streaming ──────────────────────────────────────


def test_chat_completions_text_delta() -> None:
    frame = '{"choices":[{"index":0,"delta":{"content":"你好"}}]}'
    delta = extract_delta(ModelProtocol.OPENAI_CHAT_COMPLETIONS, frame)
    assert delta is not None
    assert delta.text == "你好"


def test_chat_completions_reasoning_content_alias() -> None:
    frame = '{"choices":[{"index":0,"delta":{"reasoning_content":"思考中"}}]}'
    delta = extract_delta(ModelProtocol.OPENAI_CHAT_COMPLETIONS, frame)
    assert delta is not None
    assert delta.thinking == "思考中"


def test_chat_completions_empty_delta_carries_no_signal() -> None:
    frame = '{"choices":[{"index":0,"delta":{}}]}'
    assert extract_delta(ModelProtocol.OPENAI_CHAT_COMPLETIONS, frame) is None


def test_chat_completions_finish_reason_signals_done() -> None:
    frame = '{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}'
    delta = extract_delta(ModelProtocol.OPENAI_CHAT_COMPLETIONS, frame)
    assert delta is not None
    assert delta.done is True


def test_chat_completions_final_usage_frame_has_empty_choices() -> None:
    """开启 ``stream_options.include_usage`` 后，最后一帧 ``choices`` 为空但携带顶层 ``usage``。"""
    frame = '{"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5}}'
    delta = extract_delta(ModelProtocol.OPENAI_CHAT_COMPLETIONS, frame)
    assert delta is not None
    assert delta.usage is not None
    assert delta.usage.input_tokens == 10
    assert delta.usage.output_tokens == 5
    assert delta.done is False


# ── extract_response_text：非流式路径 ─────────────────────────────────────


def test_extract_response_text_anthropic() -> None:
    payload = {"content": [{"type": "text", "text": "答案是 42"}]}
    assert extract_response_text(ModelProtocol.ANTHROPIC_MESSAGES, payload) == "答案是 42"


def test_extract_response_text_responses_prefers_output_text_shortcut() -> None:
    payload = {"output_text": "  答案是 42  "}
    assert extract_response_text(ModelProtocol.OPENAI_RESPONSES, payload) == "答案是 42"


def test_extract_response_text_responses_falls_back_to_output_array() -> None:
    payload = {
        "output": [
            {"content": [{"type": "output_text", "text": "第一部分"}]},
            {"content": [{"type": "text", "text": "第二部分"}]},
        ]
    }
    assert extract_response_text(ModelProtocol.OPENAI_RESPONSES, payload) == "第一部分第二部分"


def test_extract_response_text_chat_completions_string_content() -> None:
    payload = {"choices": [{"message": {"content": "答案是 42"}}]}
    assert extract_response_text(ModelProtocol.OPENAI_CHAT_COMPLETIONS, payload) == "答案是 42"


def test_extract_response_text_chat_completions_block_array_content() -> None:
    payload = {"choices": [{"message": {"content": [{"type": "text", "text": "答案是 42"}]}}]}
    assert extract_response_text(ModelProtocol.OPENAI_CHAT_COMPLETIONS, payload) == "答案是 42"


def test_extract_response_text_returns_empty_string_on_malformed_payload() -> None:
    assert extract_response_text(ModelProtocol.ANTHROPIC_MESSAGES, None) == ""
    assert extract_response_text(ModelProtocol.OPENAI_CHAT_COMPLETIONS, {"choices": "not a list"}) == ""
