"""SSE 帧解析 + 三协议流事件归一化。对照 `lib/model-protocols.ts` 与

`lib/vision-model.ts::sseMessages` 逐字段移植。

## 这个模块管什么，不管什么

``extract_delta()`` 是**无状态、逐帧**的：给一帧原始 SSE ``data:`` 载荷，吐一个（或零个）
``ModelDelta``。它**不**负责把"最后一次见到的用量"粘到"流真正结束的那一帧"上——这件事
需要跨帧记忆状态，属于 ``jianti_adapters.models.gateway`` 的编排职责，不属于这个纯函数。

原因：三家协议里，"结束信号"和"用量信号"是否同一帧携带并不一致——Responses 的
``response.completed`` 一帧同时带 ``done`` 和用量；Anthropic 的 ``message_stop``（done）
和 ``message_delta``（用量）是两个不同的帧；Chat Completions 的用量只在关闭
``stream_options.include_usage`` 后的最后一帧、且可能与 ``finish_reason`` 同帧也可能不同帧。
让每个协议自己在"这是不是本协议的结束帧"里顺便决定"要不要连带汇报用量"，是把一个跨帧
状态机塞进本该无状态的解析函数里；正确的做法是解析函数只如实汇报"这一帧看到了什么"，
跨帧粘合交给调用方。
"""

from __future__ import annotations

import json
from collections.abc import Iterable
from typing import Any

from jianti_core.errors import ProviderStreamError
from jianti_domains.billing.usage import extract_token_usage
from jianti_domains.model_calls import ModelProtocol
from jianti_domains.ports import ModelDelta

_DONE_SENTINEL = "[DONE]"


def split_sse_frames(buffer: str) -> tuple[list[str], str]:
    """规范化 CRLF → 按 ``\\n\\n`` 切分事件 → 同一事件内多行 ``data:`` 拼接。

    返回 ``(frames, rest)``：``frames`` 是本次可以处理的完整事件（已提取出 ``data:``
    载荷、丢弃了其余字段如 ``event:``/``id:``），``rest`` 是缓冲区末尾还不完整的半个事件，
    调用方应该把它和下一批读到的字节拼在一起再调用一次。

    旧实现 ``sseMessages()`` 的直接移植。一个事件里没有任何 ``data:`` 行（纯注释/心跳帧、
    或只有 ``event:``/``id:`` 字段）会被丢弃——不产出空字符串占位。
    """
    normalized = buffer.replace("\r\n", "\n")
    parts = normalized.split("\n\n")
    rest = parts.pop() if parts else ""
    frames: list[str] = []
    for part in parts:
        lines = [line[len("data:") :].lstrip() for line in part.split("\n") if line.startswith("data:")]
        data = "\n".join(lines)
        if data:
            frames.append(data)
    return frames, rest


def _object_value(value: object) -> dict[str, Any] | None:
    return value if isinstance(value, dict) else None


def _first_present(mapping: dict[str, Any], *keys: str) -> object:
    """JS 的 ``a ?? b ?? c`` 在键存在但值为 ``null``/``undefined`` 时也会继续向后取——

    Python 的 ``dict.get(key, default)`` 只在**键不存在**时才用 default，键存在但值是
    ``None`` 时会原样返回 ``None``，不会继续尝试下一个键。这个辅助函数补上这条语义差异，
    是移植旧实现里一长串 ``??`` 链（本文件与 ``usage.py`` 都有）时必须用的，不能直接嵌套
    ``.get(a, .get(b, .get(c)))``。
    """
    for key in keys:
        value = mapping.get(key)
        if value is not None:
            return value
    return None


def _string_from_unknown_content(value: object) -> str:
    """旧实现 ``stringFromUnknownContent``：一个字段可能是纯字符串，也可能是一个内容块

    数组（每块取 ``text`` 或退而求其次取 ``content``），拼接成一个字符串。
    """
    if isinstance(value, str):
        return value
    if not isinstance(value, list):
        return ""
    parts: list[str] = []
    for block in value:
        item = _object_value(block)
        text = _first_present(item, "text", "content") if item is not None else None
        if isinstance(text, str):
            parts.append(text)
    return "".join(parts)


def _text_from_blocks(value: object, accepted_types: frozenset[str]) -> str:
    """旧实现 ``textFromBlocks``：只挑 ``type`` 在白名单内、且 ``text`` 是字符串的块。"""
    if not isinstance(value, list):
        return ""
    parts: list[str] = []
    for block in value:
        item = _object_value(block)
        if item is None or str(item.get("type")) not in accepted_types:
            continue
        text = item.get("text")
        if isinstance(text, str):
            parts.append(text)
    return "".join(parts)


def _extract_anthropic_delta(event: dict[str, Any]) -> ModelDelta | None:
    event_type = str(event.get("type") or "")
    if event_type == "error":
        detail = _object_value(event.get("error"))
        message = detail.get("message") if detail else None
        raise ProviderStreamError(str(message) if message else "Anthropic 流返回错误")
    if event_type == "content_block_delta":
        delta = _object_value(event.get("delta"))
        if delta is not None:
            if delta.get("type") == "text_delta" and isinstance(delta.get("text"), str):
                return ModelDelta(text=delta["text"])
            if delta.get("type") == "thinking_delta" and isinstance(delta.get("thinking"), str):
                return ModelDelta(thinking=delta["thinking"])
        return None
    if event_type == "message_delta":
        usage = extract_token_usage(ModelProtocol.ANTHROPIC_MESSAGES, event)
        return None if usage.is_empty else ModelDelta(usage=usage)
    if event_type == "message_stop":
        return ModelDelta(done=True)
    return None


def _extract_responses_delta(event: dict[str, Any]) -> ModelDelta | None:
    event_type = str(event.get("type") or "")
    if event_type == "response.output_text.delta" and isinstance(event.get("delta"), str):
        return ModelDelta(text=event["delta"])
    if ("reasoning" in event_type or "thinking" in event_type) and event_type.endswith(".delta"):
        raw = event.get("delta")
        thinking = _string_from_unknown_content(raw) or (str(raw) if raw is not None else "")
        return ModelDelta(thinking=thinking) if thinking else None
    if event_type == "response.completed":
        # Responses 的结束帧同时携带整段 response——这是三协议里唯一一个"结束"与
        # "用量"在同一帧的情形，old 实现的 { done: true, usagePayload: event.response }
        # 就是这个形状，这里原样合并进同一个 ModelDelta。
        response = event.get("response")
        usage = extract_token_usage(ModelProtocol.OPENAI_RESPONSES, response)
        return ModelDelta(done=True, usage=None if usage.is_empty else usage)
    if event_type in ("response.failed", "error"):
        response = _object_value(event.get("response"))
        detail = _object_value(response.get("error")) if response is not None else None
        if detail is None:
            detail = _object_value(event.get("error"))
        message = detail.get("message") if detail is not None else None
        raise ProviderStreamError(str(message) if message else "Responses 流返回错误")
    return None


def _extract_chat_completions_delta(event: dict[str, Any]) -> ModelDelta | None:
    choices = event.get("choices")
    first = _object_value(choices[0]) if isinstance(choices, list) and choices else None
    delta = _object_value(first.get("delta")) if first is not None else None

    text = _string_from_unknown_content(delta.get("content")) if delta is not None else ""
    thinking = (
        _string_from_unknown_content(
            _first_present(delta, "reasoning_content", "reasoning", "thinking")
        )
        if delta is not None
        else ""
    )
    usage = extract_token_usage(ModelProtocol.OPENAI_CHAT_COMPLETIONS, event) if event.get("usage") else None
    done = bool(first.get("finish_reason")) if first is not None else False

    if not text and not thinking and usage is None and not done:
        return None
    return ModelDelta(
        text=text or None,
        thinking=thinking or None,
        usage=None if usage is not None and usage.is_empty else usage,
        done=done,
    )


_EXTRACTORS = {
    ModelProtocol.ANTHROPIC_MESSAGES: _extract_anthropic_delta,
    ModelProtocol.OPENAI_RESPONSES: _extract_responses_delta,
    ModelProtocol.OPENAI_CHAT_COMPLETIONS: _extract_chat_completions_delta,
}


def extract_delta(protocol: ModelProtocol, data: str) -> ModelDelta | None:
    """把一帧 SSE ``data:`` 载荷解析成 ``ModelDelta``；没有任何信号（心跳注释帧、

    ``content_block_start``/``ping`` 这类协议内部记账事件）返回 ``None``。

    **解析失败的单帧忽略，不当作错误**（07 §2.2；网关经常插入心跳注释帧）——
    ``json.loads`` 抛异常时返回 ``None``，跟"这帧没有信号"是同一种处理。

    上游把错误编码进事件体（不是 HTTP 状态码）时抛 ``ProviderStreamError``，不是把
    ``error`` 塞进 ``ModelDelta`` 返回——见该类型的 docstring。
    """
    if data.strip() == _DONE_SENTINEL:
        return ModelDelta(done=True)
    try:
        value = json.loads(data)
    except json.JSONDecodeError:
        return None
    event = _object_value(value)
    if event is None:
        return None
    provider_error = _object_value(event.get("error"))
    if provider_error is not None:
        message = _first_present(provider_error, "message", "type")
        raise ProviderStreamError(str(message) if message else "模型流返回错误")
    return _EXTRACTORS[protocol](event)


def extract_response_text(protocol: ModelProtocol, payload: object) -> str:
    """非流式响应体里取出最终文本。旧实现 ``extractVisionResponseText`` 的直接移植。"""
    result = _object_value(payload)
    if result is None:
        return ""

    if protocol is ModelProtocol.ANTHROPIC_MESSAGES:
        return _text_from_blocks(result.get("content"), frozenset({"text"})).strip()

    if protocol is ModelProtocol.OPENAI_RESPONSES:
        output_text = result.get("output_text")
        if isinstance(output_text, str):
            return output_text.strip()
        output = result.get("output")
        if not isinstance(output, list):
            return ""
        pieces: Iterable[str] = (
            _text_from_blocks(item.get("content"), frozenset({"output_text", "text"}))
            for item in (_object_value(o) for o in output)
            if item is not None
        )
        return "".join(pieces).strip()

    choices = result.get("choices")
    if not isinstance(choices, list):
        return ""
    first = _object_value(choices[0]) if choices else None
    message = _object_value(first.get("message")) if first is not None else None
    if message is None:
        return ""
    content = message.get("content")
    if isinstance(content, str):
        return content.strip()
    return _text_from_blocks(content, frozenset({"text", "output_text"})).strip()
