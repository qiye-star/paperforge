"""``HttpModelGateway``：``ModelPort`` 的真实实现。一个共享的 ``httpx.AsyncClient``、

400 三级降级阶梯、SSE 解帧 + 空闲超时、假流式网关回退。逐条对照 docs/rebuild/07 §一/二
与 `lib/vision-model.ts`/`lib/text-model.ts`。

## 三级降级阶梯（07 §2.4）在这里的落点

第一级（去掉 ``temperature``/``response_format``/``text`` 重发一次）与第二级
（第一次的响应体匹配 thinking 不兼容模式 → 不可重试）在 ``_send_with_degradation``；
第三级（假流式网关：整个响应读完没解析出任何 SSE 事件、但 buffer 非空 → 按普通 JSON
解析）在 ``_raw_deltas``，只对 ``stream()`` 生效——``complete()`` 从一开始就是普通 JSON
响应，没有"看起来像流但其实不是"这回事。
"""

from __future__ import annotations

import json
import logging
from collections.abc import AsyncIterator
from dataclasses import replace
from typing import Any

import httpx

from jianti_adapters.models.errors import provider_error, redact_secrets, wrap_transport_error
from jianti_adapters.models.sse import iter_deltas_with_idle_timeout
from jianti_adapters.models.ssrf import ResolveFn, assert_response_not_redirected_to_private_network
from jianti_adapters.models.ssrf import resolve_hostname as _default_resolve
from jianti_core.errors import (
    EmptyModelResponseError,
    ModelTimeoutError,
    StreamAbortedError,
    ThinkingModeIncompatibleError,
)
from jianti_core.time import now
from jianti_domains.billing.protocols import HttpRequestSpec, build_request, compatibility_body
from jianti_domains.billing.retry import parse_retry_after, thinking_incompatible
from jianti_domains.billing.stream_events import extract_delta, extract_response_text, split_sse_frames
from jianti_domains.billing.usage import extract_token_usage
from jianti_domains.model_calls import (
    STREAM_IDLE_TIMEOUT_SECONDS,
    ModelCallRequest,
    ModelProfileScope,
    ModelProtocol,
)
from jianti_domains.ports import ModelCallResult, ModelDelta

logger = logging.getLogger("jianti.models")

#: 上游连接/握手异常——归为可重试的 model_network_error。不含读超时（单独处理，见
#: ``_send``）与流中途断开（``httpx.RemoteProtocolError``/``ReadError``，只在流式路径
#: 才会遇到，归为 ``StreamAbortedError``，见 ``_raw_deltas`` 的调用方）。
_TRANSPORT_ERRORS = (httpx.ConnectError, httpx.ConnectTimeout, httpx.NetworkError, httpx.ProtocolError)


async def _raw_deltas(response: httpx.Response, protocol: ModelProtocol) -> AsyncIterator[ModelDelta]:
    """把一个已经确认 2xx 的流式响应，逐帧解析成 ``ModelDelta``。

    07 §2.4 第三级：整个响应读完一个 SSE 事件都没解析出来、但 buffer 里有内容——
    按普通（非流式）响应 ``json.loads`` 一次，走非流式解析路径，产出等价的 delta 序列。
    调用方（``HttpModelGateway.stream``）看不出这次是走了第三级回退还是真的收到了流。
    """
    buffer = ""
    received_event = False
    try:
        async for chunk in response.aiter_text():
            buffer += chunk
            frames, buffer = split_sse_frames(buffer)
            for frame in frames:
                delta = extract_delta(protocol, frame)
                if delta is not None:
                    received_event = True
                    yield delta
        if not received_event:
            if not buffer.strip():
                raise EmptyModelResponseError()
            try:
                payload = json.loads(buffer)
            except json.JSONDecodeError as exc:
                raise EmptyModelResponseError() from exc
            text = extract_response_text(protocol, payload)
            if not text:
                raise EmptyModelResponseError()
            usage = extract_token_usage(protocol, payload)
            yield ModelDelta(text=text)
            yield ModelDelta(done=True, usage=None if usage.is_empty else usage)
    finally:
        await response.aclose()


class HttpModelGateway:
    """``ModelPort`` 的真实实现。``idle_timeout_seconds``/``resolve`` 都是可注入的构造

    参数——不是让生产代码换着用，是让 ``tests/unit`` 能在断网、毫秒级的时间尺度上测这个
    类（``respx`` 接管 httpx 的传输层，但不接管 ``socket.getaddrinfo``，所以 SSRF 复查
    要单独可注入，否则测试会真的去解析域名）。
    """

    def __init__(
        self,
        *,
        idle_timeout_seconds: float = STREAM_IDLE_TIMEOUT_SECONDS,
        resolve: ResolveFn = _default_resolve,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        self._idle_timeout_seconds = idle_timeout_seconds
        self._resolve = resolve
        self._client = client or httpx.AsyncClient(follow_redirects=True)

    async def _send(
        self,
        spec: HttpRequestSpec,
        *,
        timeout: float,  # noqa: ASYNC109 -- 透传给 httpx 的每请求超时，不是重造 asyncio.timeout
        stream: bool,
    ) -> httpx.Response:
        request = self._client.build_request(
            "POST", spec.endpoint, headers=spec.headers, json=spec.body, timeout=timeout
        )
        try:
            return await self._client.send(request, stream=stream)
        except httpx.ReadTimeout as exc:
            raise ModelTimeoutError() from exc
        except _TRANSPORT_ERRORS as exc:
            raise wrap_transport_error(exc) from exc

    async def _send_with_degradation(
        self,
        initial_spec: HttpRequestSpec,
        *,
        timeout: float,  # noqa: ASYNC109 -- 同上，透传超时
        stream: bool,
        scope: ModelProfileScope,
        secret: str,
    ) -> httpx.Response:
        """07 §2.4 第一/二级 + §3.3 的重定向后复查，``stream()``/``complete()`` 共用。

        ``secret``——这条 profile 解密出的真实 API Key，只用来在下面几处
        ``logger.warning`` 里脱敏（见 ``jianti_adapters.models.errors.redact_secrets``），
        判定 thinking 不兼容仍然读**未脱敏**的原始响应体，两者不能共用同一份文本。
        """
        response = await self._send(initial_spec, timeout=timeout, stream=stream)
        if response.status_code == 400:
            first_detail = (await response.aread())[:1200].decode("utf-8", errors="replace")
            logger.warning(
                "模型网关：上游返回 400，尝试兼容重发。detail=%s", redact_secrets(first_detail, secret)
            )
            await response.aclose()
            fallback_spec = replace(initial_spec, body=compatibility_body(initial_spec.body))
            response = await self._send(fallback_spec, timeout=timeout, stream=stream)
            if response.status_code >= 400:
                retry_detail = (await response.aread())[:1200].decode("utf-8", errors="replace")
                await response.aclose()
                # 是第一次的响应体决定"thinking 不兼容"这个判定，不是第二次——兼容重发
                # 去掉 response_format 之后网关往往换一句更泛的报错，thinking 的线索只在
                # 第一次里（07 §2.4 原文强调）。
                if thinking_incompatible(first_detail):
                    raise ThinkingModeIncompatibleError()
                logger.warning(
                    "模型网关：兼容重发后仍失败。status=%s detail=%s",
                    response.status_code,
                    redact_secrets(retry_detail, secret),
                )
                retry_after = parse_retry_after(response.headers.get("retry-after"), now=now())
                raise provider_error(response.status_code, retry_detail, retry_after_seconds=retry_after)
        elif response.status_code >= 400:
            detail = (await response.aread())[:1200].decode("utf-8", errors="replace")
            await response.aclose()
            logger.warning(
                "模型网关：上游返回 %s。detail=%s", response.status_code, redact_secrets(detail, secret)
            )
            retry_after = parse_retry_after(response.headers.get("retry-after"), now=now())
            raise provider_error(response.status_code, detail, retry_after_seconds=retry_after)

        if scope is not ModelProfileScope.PLATFORM:
            # 07 §3.3："拒绝重定向到私有网段"只对 tenant/personal scope 生效；platform
            # scope 由运营负责，且是更高频的路径，不为它多付一次 DNS 解析的延迟。
            assert_response_not_redirected_to_private_network(response, resolve=self._resolve)
        return response

    def stream(self, request: ModelCallRequest) -> AsyncIterator[ModelDelta]:
        return self._stream_impl(request)

    async def _stream_impl(self, request: ModelCallRequest) -> AsyncIterator[ModelDelta]:
        spec = build_request(request, stream=True)
        response = await self._send_with_degradation(
            spec,
            timeout=request.profile.timeout_seconds,
            stream=True,
            scope=request.profile.scope,
            secret=request.profile.api_key.get_secret_value(),
        )
        raw = _raw_deltas(response, request.profile.protocol)
        last_usage = None
        try:
            async for delta in iter_deltas_with_idle_timeout(raw, self._idle_timeout_seconds):
                if delta.usage is not None:
                    last_usage = delta.usage
                if delta.done:
                    yield ModelDelta(done=True, usage=delta.usage or last_usage)
                    return
                yield delta
        except (httpx.RemoteProtocolError, httpx.ReadError) as exc:
            raise StreamAbortedError() from exc
        # 流正常读完（上游断连而不发送任何结束标记）但从没见过 done 帧——仍然要产出一帧，
        # 否则调用方（MeteredModel/08 的识题服务）永远等不到"流已经完成"的信号，
        # ModelPort.stream 的契约（成功路径恰好一帧 done=True）不能因为上游行为不规范而破例。
        yield ModelDelta(done=True, usage=last_usage)

    async def complete(self, request: ModelCallRequest) -> ModelCallResult:
        spec = build_request(request, stream=False)
        response = await self._send_with_degradation(
            spec,
            timeout=request.profile.timeout_seconds,
            stream=False,
            scope=request.profile.scope,
            secret=request.profile.api_key.get_secret_value(),
        )
        try:
            body = await response.aread()
        finally:
            await response.aclose()
        payload: Any = json.loads(body)
        text = extract_response_text(request.profile.protocol, payload)
        if not text:
            raise EmptyModelResponseError()
        usage = extract_token_usage(request.profile.protocol, payload)
        return ModelCallResult(
            text=text,
            usage=usage,
            profile_id=request.profile.profile_id,
            model=request.profile.model,
        )

    async def aclose(self) -> None:
        await self._client.aclose()
