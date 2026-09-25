"""400 降级三级阶梯的黄金测试，打在真实的 ``HttpModelGateway`` 上（``respx`` 接管

httpx 传输层，断网可跑）。07 §2.4：

- **第一级**：收到 400 → 用 ``compatibility_body()`` 重发一次
- **第二级**：重发仍失败，且**第一次**的响应体匹配 thinking 不兼容模式 → 抛不可重试的
  ``ThinkingModeIncompatibleError``
- **第三级**：假流式网关——整个响应读完没有任何 SSE 事件，但 buffer 非空 → 按普通 JSON
  解析（只对 ``stream()`` 生效）
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from uuid import uuid4

import httpx
import pytest
import respx
from pydantic import SecretStr

from jianti_adapters.models.gateway import HttpModelGateway
from jianti_core.errors import ModelError, ModelRequestRejectedError, ThinkingModeIncompatibleError
from jianti_domains.model_calls import (
    ModelCallRequest,
    ModelPrices,
    ModelProfileScope,
    ModelProtocol,
    ResolvedModelProfile,
    UsageContext,
    UsagePurpose,
)
from jianti_domains.ports import ModelDelta

_BASE_URL = "https://api.example.test"
_ENDPOINT_PATH = "/v1/chat/completions"


def _profile() -> ResolvedModelProfile:
    return ResolvedModelProfile(
        profile_id=uuid4(),
        display_name="测试模型",
        protocol=ModelProtocol.OPENAI_CHAT_COMPLETIONS,
        scope=ModelProfileScope.PLATFORM,  # 跳过 SSRF 重定向复查，专注测降级逻辑
        base_url=f"{_BASE_URL}/v1",
        model="test-model",
        api_key=SecretStr("sk-test"),
        timeout_seconds=30.0,
        is_multimodal=True,
        prices=ModelPrices(),
    )


def _request(*, json_mode: bool = True) -> ModelCallRequest:
    return ModelCallRequest(
        profile=_profile(),
        system="你是一位阅卷老师。",
        text="请识别这道题目。",
        meter=UsageContext(purpose=UsagePurpose.PAGE_EXTRACTION),
        json_mode=json_mode,
    )


def _success_body(text: str = "识别结果") -> dict[str, object]:
    return {
        "choices": [{"message": {"content": text}, "finish_reason": "stop"}],
        "usage": {"prompt_tokens": 100, "completion_tokens": 20},
    }


# ── 第一级：去掉 temperature/response_format/text 重发一次 ─────────────────


@pytest.mark.respx(base_url=_BASE_URL)
async def test_level_one_resends_without_temperature_response_format_and_text(
    respx_mock: respx.MockRouter,
) -> None:
    route = respx_mock.post(_ENDPOINT_PATH).mock(
        side_effect=[
            httpx.Response(400, text="unknown field: response_format is not supported"),
            httpx.Response(200, json=_success_body()),
        ]
    )
    gateway = HttpModelGateway()
    result = await gateway.complete(_request(json_mode=True))

    assert route.call_count == 2
    assert result.text == "识别结果"

    second_body = json.loads(route.calls[1].request.content)
    assert "temperature" not in second_body
    assert "response_format" not in second_body
    assert "text" not in second_body
    # 其余字段原样保留，不是整个 body 被清空重建。
    assert second_body["model"] == "test-model"


@pytest.mark.respx(base_url=_BASE_URL)
async def test_level_one_succeeding_retry_does_not_raise(respx_mock: respx.MockRouter) -> None:
    """确认降级成功后调用方拿到的是**正常**结果，不会因为第一次 400 而额外报错。"""
    respx_mock.post(_ENDPOINT_PATH).mock(
        side_effect=[httpx.Response(400, text="bad request"), httpx.Response(200, json=_success_body("成功"))]
    )
    gateway = HttpModelGateway()
    result = await gateway.complete(_request())
    assert result.text == "成功"


# ── 第二级：thinking 不兼容——第一次的响应体决定判定，不是第二次 ────────────


@pytest.mark.respx(base_url=_BASE_URL)
async def test_level_two_flags_thinking_incompatible_and_marks_it_not_retryable(
    respx_mock: respx.MockRouter,
) -> None:
    respx_mock.post(_ENDPOINT_PATH).mock(
        side_effect=[
            httpx.Response(400, text="Error: invalid thinking parameter for this model"),
            httpx.Response(400, text="bad request"),  # 兼容重发后换了一句更泛的报错
        ]
    )
    gateway = HttpModelGateway()
    with pytest.raises(ThinkingModeIncompatibleError) as caught:
        await gateway.complete(_request())
    assert caught.value.retryable is False
    assert caught.value.status == 422


@pytest.mark.respx(base_url=_BASE_URL)
async def test_level_two_judgment_uses_the_first_response_not_the_second(
    respx_mock: respx.MockRouter,
) -> None:
    """反例：如果 thinking 不兼容的线索只在**第二次**响应体里，不该被误判——

    07 §2.4 原文明确是"第一次的响应体"决定这个判定。
    """
    respx_mock.post(_ENDPOINT_PATH).mock(
        side_effect=[
            httpx.Response(400, text="just a generic bad request"),
            httpx.Response(400, text="invalid thinking parameter"),  # 只在第二次出现
        ]
    )
    gateway = HttpModelGateway()
    with pytest.raises(ModelRequestRejectedError):
        await gateway.complete(_request())


# ── 第三级：假流式网关回退 ──────────────────────────────────────────────


@pytest.mark.respx(base_url=_BASE_URL)
async def test_level_three_falls_back_to_non_streaming_parse(respx_mock: respx.MockRouter) -> None:
    """少数兼容网关忽略 ``stream=true``，整个响应只有一份普通 JSON、没有任何 SSE

    ``data:`` 帧。回退后仍要产出正常的 delta 序列（文本 + 带用量的终帧），调用方
    不应该能分辨出这次走了回退。
    """
    respx_mock.post(_ENDPOINT_PATH).mock(return_value=httpx.Response(200, json=_success_body("假流式结果")))
    gateway = HttpModelGateway()

    deltas: list[ModelDelta] = [d async for d in gateway.stream(_request())]

    text = "".join(d.text or "" for d in deltas)
    assert text == "假流式结果"
    assert deltas[-1].done is True
    assert deltas[-1].usage is not None
    assert deltas[-1].usage.input_tokens == 100
    assert deltas[-1].usage.output_tokens == 20


@pytest.mark.respx(base_url=_BASE_URL)
async def test_real_sse_stream_does_not_trigger_the_fallback(respx_mock: respx.MockRouter) -> None:
    """反例：真正的 SSE 流不应该触发第三级回退——确认回退只在"一个事件都没解析出来"

    时才发生，不是每次流式调用都会走一遍非流式解析。
    """

    async def _sse_body() -> AsyncIterator[bytes]:
        frames = [
            'data: {"choices":[{"delta":{"content":"真"}}]}\n\n',
            'data: {"choices":[{"delta":{"content":"流"}}]}\n\n',
            'data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":2}}\n\n',
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
            "data: [DONE]\n\n",
        ]
        for frame in frames:
            yield frame.encode("utf-8")

    respx_mock.post(_ENDPOINT_PATH).mock(
        return_value=httpx.Response(200, content=_sse_body(), headers={"content-type": "text/event-stream"})
    )
    gateway = HttpModelGateway()
    deltas = [d async for d in gateway.stream(_request())]
    text = "".join(d.text or "" for d in deltas)
    assert text == "真流"
    assert deltas[-1].done is True


# ── 非 400 的直接失败路径也要走可重试判定 ───────────────────────────────


@pytest.mark.respx(base_url=_BASE_URL)
async def test_non_400_error_status_does_not_trigger_degradation_ladder(
    respx_mock: respx.MockRouter,
) -> None:
    """500 不是 400，不该走三级阶梯——直接映射成可重试的 ``ModelError``。"""
    route = respx_mock.post(_ENDPOINT_PATH).mock(return_value=httpx.Response(500, text="internal error"))
    gateway = HttpModelGateway()
    with pytest.raises(ModelError) as caught:
        await gateway.complete(_request())
    assert caught.value.retryable is True
    assert route.call_count == 1  # 没有额外的重发
