"""三协议请求体构造。对照 `lib/model-protocols.ts::buildVisionHttpRequest` 逐字段移植——

**逐字段核对，不要凭印象写**：这段逻辑里最容易丢的是图文顺序，三个协议里其实是两种排布，
不是"一种一种一种"：**只有 Anthropic 把图片放在前面、原文文本放在数组最后**；Chat
Completions 与 Responses 都是"文本（Responses 的 ``input_text`` / Chat Completions 的
``text``）在前，带标签的图在后"。docs/rebuild/07 的原表格在这里写错过一次，已在该文档的
执行记录里改正——这里的实现以 `lib/model-protocols.ts` 第 66-145 行的真实代码为准，不是
以那张表为准。

纯逻辑，零 IO——不 import httpx（domain-purity 契约禁止），产出的 ``HttpRequestSpec`` 交给
``jianti_adapters.models.gateway`` 去真正发送。
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit, urlunsplit

from jianti_domains.model_calls import (
    ANTHROPIC_DEFAULT_MAX_TOKENS,
    DEFAULT_TEMPERATURE,
    ModelCallRequest,
    ModelImage,
    ModelProtocol,
)

_ENDPOINT_SUFFIX: Mapping[ModelProtocol, str] = {
    ModelProtocol.OPENAI_CHAT_COMPLETIONS: "/chat/completions",
    ModelProtocol.OPENAI_RESPONSES: "/responses",
    ModelProtocol.ANTHROPIC_MESSAGES: "/messages",
}

_ANTHROPIC_VERSION = "2023-06-01"


def endpoint_for_protocol(base_url: str, protocol: ModelProtocol) -> str:
    """把用户填的 base URL 拼成真正的请求端点，**幂等**：只在 path 尚未以对应后缀结尾时

    才追加，这样用户粘贴 ``https://x.com/v1`` 或完整的
    ``https://x.com/v1/chat/completions`` 都能工作。旧实现 ``endpointForProtocol`` 的
    直接移植，用 ``urlsplit``/``urlunsplit`` 代替 JS 的 ``URL`` 对象。
    """
    suffix = _ENDPOINT_SUFFIX[protocol]
    scheme, netloc, path, query, fragment = urlsplit(base_url)
    path = path.rstrip("/")
    if not path.endswith(suffix):
        path = path + suffix
    return urlunsplit((scheme, netloc, path, query, fragment))


def models_endpoint_for(base_url: str) -> str:
    """模型列表端点：去掉教师可能误贴的 ``/chat/completions`` 等调用后缀，再拼 ``/models``。"""
    scheme, netloc, path, query, fragment = urlsplit(base_url)
    path = path.rstrip("/")
    for suffix in _ENDPOINT_SUFFIX.values():
        if path.endswith(suffix):
            path = path[: -len(suffix)]
            break
    return urlunsplit((scheme, netloc, path + "/models", query, fragment))


@dataclass(frozen=True, slots=True)
class HttpRequestSpec:
    """``build_request()`` 的产物。刻意**不**放进 ``ports.py``——它是 billing 与

    ``jianti_adapters.models.gateway`` 之间的私下约定，不是 ``ModelPort`` 契约的一部分；
    放进 Port 就等于把"我们用 HTTP 说话"写进领域接口，08 阶段要求的假实现也得凭空造一个
    endpoint。

    ``headers`` 里含 ``Authorization``/``x-api-key`` 明文——本类**永远不进日志**，
    ``jianti_adapters.models.gateway`` 记请求日志时只记 ``endpoint`` 与 ``protocol``。
    """

    protocol: ModelProtocol
    endpoint: str
    headers: Mapping[str, str]
    body: Mapping[str, Any]


def _data_url(image: ModelImage) -> str:
    """Responses 与 Chat Completions 两协议都收 data URL；Anthropic 收拆开的

    ``{type, media_type, data}``，不需要这个函数。``ModelImage`` 统一以拆开的形式承载
    （见该类型的 docstring），这里按需要重新拼成 data URL 字符串。
    """
    return f"data:{image.media_type};base64,{image.data_base64}"


def _build_anthropic(request: ModelCallRequest, endpoint: str, *, stream: bool) -> HttpRequestSpec:
    content: list[dict[str, Any]] = []
    for image in request.images:
        content.append({"type": "text", "text": image.label})
        content.append(
            {
                "type": "image",
                "source": {
                    "type": "base64",
                    "media_type": image.media_type,
                    "data": image.data_base64,
                },
            }
        )
    content.append({"type": "text", "text": request.text})

    body: dict[str, Any] = {
        "model": request.profile.model,
        "max_tokens": request.max_output_tokens or ANTHROPIC_DEFAULT_MAX_TOKENS,
        "temperature": request.temperature if request.temperature is not None else DEFAULT_TEMPERATURE,
        "system": request.system,
        "messages": [{"role": "user", "content": content}],
    }
    if stream:
        body["stream"] = True

    return HttpRequestSpec(
        protocol=ModelProtocol.ANTHROPIC_MESSAGES,
        endpoint=endpoint,
        headers={
            "content-type": "application/json",
            "x-api-key": request.profile.api_key.get_secret_value(),
            "anthropic-version": _ANTHROPIC_VERSION,
        },
        body=body,
    )


def _build_responses(request: ModelCallRequest, endpoint: str, *, stream: bool) -> HttpRequestSpec:
    content: list[dict[str, Any]] = [{"type": "input_text", "text": request.text}]
    for image in request.images:
        content.append({"type": "input_text", "text": image.label})
        content.append({"type": "input_image", "image_url": _data_url(image), "detail": "high"})

    body: dict[str, Any] = {
        "model": request.profile.model,
        "instructions": request.system,
        "input": [{"role": "user", "content": content}],
        "reasoning": {"effort": "none"},
        "temperature": request.temperature if request.temperature is not None else DEFAULT_TEMPERATURE,
    }
    if request.max_output_tokens:
        body["max_output_tokens"] = request.max_output_tokens
    if request.json_mode:
        body["text"] = {"format": {"type": "json_object"}}
    if stream:
        body["stream"] = True

    return HttpRequestSpec(
        protocol=ModelProtocol.OPENAI_RESPONSES,
        endpoint=endpoint,
        headers={
            "authorization": f"Bearer {request.profile.api_key.get_secret_value()}",
            "content-type": "application/json",
        },
        body=body,
    )


def _build_chat_completions(
    request: ModelCallRequest, endpoint: str, *, stream: bool
) -> HttpRequestSpec:
    content: list[dict[str, Any]] = [{"type": "text", "text": request.text}]
    for image in request.images:
        content.append({"type": "text", "text": image.label})
        content.append({"type": "image_url", "image_url": {"url": _data_url(image), "detail": "high"}})

    body: dict[str, Any] = {
        "model": request.profile.model,
        "reasoning_effort": "none",
        "temperature": request.temperature if request.temperature is not None else DEFAULT_TEMPERATURE,
        "messages": [
            {"role": "system", "content": request.system},
            {"role": "user", "content": content},
        ],
    }
    if request.max_output_tokens:
        body["max_tokens"] = request.max_output_tokens
    if request.json_mode:
        body["response_format"] = {"type": "json_object"}
    if stream:
        body["stream"] = True
        body["stream_options"] = {"include_usage": True}

    return HttpRequestSpec(
        protocol=ModelProtocol.OPENAI_CHAT_COMPLETIONS,
        endpoint=endpoint,
        headers={
            "authorization": f"Bearer {request.profile.api_key.get_secret_value()}",
            "content-type": "application/json",
        },
        body=body,
    )


_BUILDERS = {
    ModelProtocol.ANTHROPIC_MESSAGES: _build_anthropic,
    ModelProtocol.OPENAI_RESPONSES: _build_responses,
    ModelProtocol.OPENAI_CHAT_COMPLETIONS: _build_chat_completions,
}


def build_request(request: ModelCallRequest, *, stream: bool) -> HttpRequestSpec:
    """把 ``ModelCallRequest`` 按 ``request.profile.protocol`` 分发给对应的协议构造器。

    ``stream`` 是独立于 ``ModelCallRequest`` 的参数，不是它的字段——是否流式是
    ``ModelPort.stream``/``.complete`` 两个方法的区别，不是"这次调用想要什么"这件事本身
    的一部分（同一个 ``ModelCallRequest`` 理论上可以既拿去流式调用也拿去非流式调用）。
    """
    protocol = request.profile.protocol
    endpoint = endpoint_for_protocol(request.profile.base_url, protocol)
    return _BUILDERS[protocol](request, endpoint, stream=stream)


def compatibility_body(body: Mapping[str, Any]) -> dict[str, Any]:
    """07 §2.4 第一级降级：去掉 ``temperature``、``response_format``、``text``

    （Responses 的 JSON 模式容器）。旧实现 ``compatibilityBody()`` 的直接移植——很多兼容
    网关不认这几个字段。

    旧系统这里有个未修复的不一致：``vision-model.ts`` 的流式路径对**任何** 400 都用这个
    函数重发一次，但非流式路径（``callVisionModel``/``callTextModel``）只在
    ``jsonMode`` 为真时才重发。新实现统一成"收到 400 就重发"（07 §2.4 原文措辞就是
    "收到 HTTP 400 时"，没有 jsonMode 前提）——采用旧实现里经过更多实战验证的流式路径
    的行为，而不是复制这处大概率是遗留不一致而非有意设计的分支差异。
    """
    fallback = dict(body)
    fallback.pop("temperature", None)
    fallback.pop("response_format", None)
    fallback.pop("text", None)
    return fallback
