"""拉取服务商模型列表（docs/rebuild/10c §2.2），实现 ``ModelListingPort``。

安全要点（这是一个由用户填地址、服务端代发的出站请求）：

- 每一跳都先过 ``assert_public_host``——内网地址抛 ``PrivateNetworkBaseUrlError``（422）
- **不自动跟随重定向**，只手动跟随同源重定向（最多 2 次）；跨源重定向直接判失败，
  Key（``Authorization`` / ``x-api-key``）绝不会被带到别的主机
- 响应体流式读取，超过上限即中止；总超时 10 秒
- Key 只在这一次请求里用，不落库、不进日志；不计量（列模型不消耗 token）

上游的各种失败收敛成 ``ListingFailure``，由领域层回退到目录建议模型——不是错误页。
"""

from __future__ import annotations

import json
import logging
import socket
from decimal import Decimal, InvalidOperation
from typing import Any
from urllib.parse import urljoin, urlsplit

import httpx

from jianti_adapters.models.ssrf import ResolveFn, assert_public_host, resolve_hostname
from jianti_domains.billing.catalog import ListedModel, ListingFailure, ListingOutcome, ListStrategy
from jianti_domains.billing.ports import ListingTarget
from jianti_domains.billing.protocols import models_endpoint_for

logger = logging.getLogger("jianti.models.discovery")

_ANTHROPIC_VERSION = "2023-06-01"
_MAX_REDIRECTS = 2
_PER_MILLION = Decimal(1_000_000)


class _ListingError(Exception):
    def __init__(self, failure: ListingFailure) -> None:
        super().__init__(failure.value)
        self.failure = failure


def _status_failure(status: int) -> ListingFailure:
    if status in (401, 403):
        return ListingFailure.AUTH_FAILED
    if status in (404, 405):
        return ListingFailure.NOT_SUPPORTED
    if status == 429:
        return ListingFailure.RATE_LIMITED
    if status >= 500:
        return ListingFailure.PROVIDER_ERROR
    return ListingFailure.REJECTED


def _origin(url: str) -> tuple[str, str, int | None]:
    parts = urlsplit(url)
    return parts.scheme.lower(), (parts.hostname or "").lower(), parts.port


def _dict(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _int(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and value > 0 else None


def _per_token_to_per_million(value: Any) -> Decimal | None:
    """OpenRouter 的 ``pricing.prompt`` 是每 token 美元价的字符串；负数表示"动态定价"，不采用。"""
    try:
        per_token = Decimal(str(value))
    except (InvalidOperation, ValueError):
        return None
    if per_token < 0:
        return None
    return per_token * _PER_MILLION


def _openai_item(item: dict[str, Any]) -> ListedModel | None:
    model_id = item.get("id")
    if not isinstance(model_id, str) or not model_id:
        return None
    modalities = _dict(item.get("architecture")).get("input_modalities")
    vision = "image" in modalities if isinstance(modalities, list) else None
    pricing = _dict(item.get("pricing"))
    top = _dict(item.get("top_provider"))
    name = item.get("name")
    return ListedModel(
        id=model_id,
        display_name=name if isinstance(name, str) and name else None,
        vision=vision,
        context=_int(item.get("context_length")) or _int(item.get("context_window")),
        max_output=_int(top.get("max_completion_tokens")),
        input_usd=_per_token_to_per_million(pricing["prompt"]) if "prompt" in pricing else None,
        output_usd=_per_token_to_per_million(pricing["completion"]) if "completion" in pricing else None,
    )


def _anthropic_item(item: dict[str, Any]) -> ListedModel | None:
    model_id = item.get("id")
    if not isinstance(model_id, str) or not model_id:
        return None
    image_input = _dict(item.get("capabilities")).get("image_input")
    if isinstance(image_input, dict):
        image_input = image_input.get("supported")
    name = item.get("display_name")
    return ListedModel(
        id=model_id,
        display_name=name if isinstance(name, str) and name else None,
        vision=image_input if isinstance(image_input, bool) else None,
        context=_int(item.get("max_input_tokens")),
        max_output=_int(item.get("max_tokens")),
    )


class HttpModelDiscovery:
    def __init__(
        self,
        *,
        resolve: ResolveFn = resolve_hostname,
        transport: httpx.AsyncBaseTransport | None = None,
        timeout: httpx.Timeout | None = None,
        max_bytes: int = 4 * 1024 * 1024,
        max_pages: int = 5,
        max_models: int = 2000,
    ) -> None:
        self._resolve = resolve
        self._transport = transport
        self._timeout = timeout or httpx.Timeout(10.0, connect=5.0)
        self._max_bytes = max_bytes
        self._max_pages = max_pages
        self._max_models = max_models

    async def list_models(self, target: ListingTarget) -> ListingOutcome:
        if target.strategy is ListStrategy.NONE:
            return ListingOutcome(attempted=False)
        try:
            async with httpx.AsyncClient(
                transport=self._transport, timeout=self._timeout, follow_redirects=False
            ) as client:
                if target.strategy is ListStrategy.ANTHROPIC:
                    models = await self._list_anthropic(client, target)
                else:
                    models = await self._list_openai(client, target)
        except _ListingError as exc:
            logger.info("model listing failed: %s", exc.failure.value)
            return ListingOutcome(attempted=True, failure=exc.failure)
        except httpx.TimeoutException:
            return ListingOutcome(attempted=True, failure=ListingFailure.TIMEOUT)
        except (httpx.TransportError, socket.gaierror, OSError):
            return ListingOutcome(attempted=True, failure=ListingFailure.NETWORK_ERROR)
        return ListingOutcome(attempted=True, models=tuple(models[: self._max_models]))

    async def _list_openai(self, client: httpx.AsyncClient, target: ListingTarget) -> list[ListedModel]:
        headers = {"Accept": "application/json"}
        if target.api_key:
            headers["Authorization"] = f"Bearer {target.api_key}"
        url = models_endpoint_for(target.base_url)
        payload = await self._get_json(client, url, headers, dict(target.query))
        items = payload.get("data") if isinstance(payload, dict) else payload
        if not isinstance(items, list):
            raise _ListingError(ListingFailure.INVALID_RESPONSE)
        parsed = (_openai_item(item) for item in items if isinstance(item, dict))
        return [model for model in parsed if model is not None]

    async def _list_anthropic(self, client: httpx.AsyncClient, target: ListingTarget) -> list[ListedModel]:
        headers = {"Accept": "application/json", "anthropic-version": _ANTHROPIC_VERSION}
        if target.api_key:
            headers["x-api-key"] = target.api_key
        url = models_endpoint_for(target.base_url)
        params: dict[str, str] = {"limit": "1000", **dict(target.query)}
        models: list[ListedModel] = []
        for _ in range(self._max_pages):
            payload = await self._get_json(client, url, headers, params)
            if not isinstance(payload, dict) or not isinstance(payload.get("data"), list):
                raise _ListingError(ListingFailure.INVALID_RESPONSE)
            parsed = (_anthropic_item(item) for item in payload["data"] if isinstance(item, dict))
            models.extend(model for model in parsed if model is not None)
            last_id = payload.get("last_id")
            if not payload.get("has_more") or not isinstance(last_id, str) or len(models) >= self._max_models:
                break
            params = {**params, "after_id": last_id}
        return models

    async def _get_json(
        self, client: httpx.AsyncClient, url: str, headers: dict[str, str], params: dict[str, str]
    ) -> Any:
        origin = _origin(url)
        for _ in range(_MAX_REDIRECTS + 1):
            assert_public_host(url, resolve=self._resolve)
            async with client.stream("GET", url, headers=headers, params=params) as response:
                if response.is_redirect:
                    location = response.headers.get("location")
                    if not location:
                        raise _ListingError(ListingFailure.INVALID_RESPONSE)
                    url = urljoin(str(response.url), location)
                    if _origin(url) != origin:
                        raise _ListingError(ListingFailure.REDIRECTED)
                    params = {}  # 重定向目标自带完整查询串
                    continue
                if response.status_code >= 400:
                    raise _ListingError(_status_failure(response.status_code))
                body = bytearray()
                async for chunk in response.aiter_bytes():
                    body.extend(chunk)
                    if len(body) > self._max_bytes:
                        raise _ListingError(ListingFailure.TOO_LARGE)
            try:
                return json.loads(bytes(body))
            except ValueError as exc:
                raise _ListingError(ListingFailure.INVALID_RESPONSE) from exc
        raise _ListingError(ListingFailure.REDIRECTED)
