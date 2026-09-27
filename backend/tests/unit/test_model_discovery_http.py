"""``HttpModelDiscovery``（docs/rebuild/10c §2.2）：断网可跑——httpx ``MockTransport`` + 注入的 DNS。"""

from __future__ import annotations

import json
import logging
from collections.abc import Callable
from decimal import Decimal

import httpx
import pytest

from jianti_adapters.models.discovery import HttpModelDiscovery
from jianti_core.errors import PrivateNetworkBaseUrlError
from jianti_domains.billing.catalog import ListingFailure, ListStrategy
from jianti_domains.billing.ports import ListingTarget

KEY = "sk-test-secret-value-1234"


def _public(_host: str) -> list[str]:
    return ["93.184.216.34"]


def _discovery(handler: Callable[[httpx.Request], httpx.Response], **kwargs: object) -> HttpModelDiscovery:
    return HttpModelDiscovery(resolve=_public, transport=httpx.MockTransport(handler), **kwargs)  # type: ignore[arg-type]


def _target(strategy: ListStrategy = ListStrategy.OPENAI, **kwargs: object) -> ListingTarget:
    fields: dict[str, object] = {
        "base_url": "https://api.example.com/v1",
        "strategy": strategy,
        "api_key": KEY,
    }
    fields.update(kwargs)
    return ListingTarget(**fields)  # type: ignore[arg-type]


async def test_openai_list_is_parsed_with_bearer_key() -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(
            200, json={"object": "list", "data": [{"id": "qwen-vl-max"}, {"id": "qwen-max"}, {}]}
        )

    outcome = await _discovery(handler).list_models(_target())
    assert outcome.attempted and outcome.failure is None
    assert [m.id for m in outcome.models] == ["qwen-vl-max", "qwen-max"]
    assert str(seen[0].url) == "https://api.example.com/v1/models"
    assert seen[0].headers["authorization"] == f"Bearer {KEY}"


async def test_list_query_is_sent() -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"data": []})

    await _discovery(handler).list_models(_target(query=(("sub_type", "chat"),)))
    assert seen[0].url.params["sub_type"] == "chat"


async def test_ollama_sends_no_auth_header_without_key_and_accepts_bare_list() -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json=[{"id": "llava:13b"}])

    outcome = await _discovery(handler).list_models(
        _target(ListStrategy.OLLAMA, base_url="http://localhost:11434/v1", api_key=None)
    )
    assert [m.id for m in outcome.models] == ["llava:13b"]
    assert "authorization" not in seen[0].headers


async def test_openrouter_hints_are_parsed() -> None:
    body = {
        "data": [
            {
                "id": "openai/gpt-4o",
                "name": "GPT-4o",
                "context_length": 128000,
                "architecture": {"input_modalities": ["text", "image"]},
                "pricing": {"prompt": "0.0000025", "completion": "0.00001"},
                "top_provider": {"max_completion_tokens": 16384},
            },
            {"id": "x/text", "architecture": {"input_modalities": ["text"]}, "pricing": {"prompt": "-1"}},
        ]
    }
    outcome = await _discovery(lambda _r: httpx.Response(200, json=body)).list_models(_target())
    gpt, text = outcome.models
    assert (gpt.display_name, gpt.vision, gpt.context, gpt.max_output) == ("GPT-4o", True, 128000, 16384)
    assert gpt.input_usd == Decimal("2.5")
    assert gpt.output_usd == Decimal("10")
    assert (text.vision, text.input_usd) == (False, None)


async def test_anthropic_headers_capabilities_and_pagination() -> None:
    seen: list[httpx.Request] = []
    pages = [
        {
            "data": [
                {"id": "claude-a", "display_name": "A", "capabilities": {"image_input": {"supported": True}}}
            ],
            "has_more": True,
            "last_id": "claude-a",
        },
        {"data": [{"id": "claude-b", "max_input_tokens": 200000, "max_tokens": 64000}], "has_more": False},
    ]

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json=pages[len(seen) - 1])

    outcome = await _discovery(handler).list_models(
        _target(ListStrategy.ANTHROPIC, base_url="https://api.anthropic.com/v1")
    )
    assert [(m.id, m.display_name, m.vision) for m in outcome.models] == [
        ("claude-a", "A", True),
        ("claude-b", None, None),
    ]
    assert outcome.models[1].context == 200000
    assert seen[0].headers["x-api-key"] == KEY
    assert seen[0].headers["anthropic-version"] == "2023-06-01"
    assert "authorization" not in seen[0].headers
    assert seen[1].url.params["after_id"] == "claude-a"


async def test_none_strategy_makes_no_request() -> None:
    def handler(_request: httpx.Request) -> httpx.Response:
        raise AssertionError("不应发请求")

    outcome = await _discovery(handler).list_models(_target(ListStrategy.NONE))
    assert outcome.attempted is False


@pytest.mark.parametrize(
    ("status", "failure"),
    [
        (401, ListingFailure.AUTH_FAILED),
        (403, ListingFailure.AUTH_FAILED),
        (404, ListingFailure.NOT_SUPPORTED),
        (405, ListingFailure.NOT_SUPPORTED),
        (429, ListingFailure.RATE_LIMITED),
        (503, ListingFailure.PROVIDER_ERROR),
        (400, ListingFailure.REJECTED),
    ],
)
async def test_status_codes_map_to_failures(status: int, failure: ListingFailure) -> None:
    outcome = await _discovery(lambda _r: httpx.Response(status, json={"error": "x"})).list_models(_target())
    assert (outcome.attempted, outcome.failure, outcome.models) == (True, failure, ())


async def test_timeout_network_and_bad_json() -> None:
    def timeout(_r: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("slow")

    def down(_r: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused")

    assert (await _discovery(timeout).list_models(_target())).failure is ListingFailure.TIMEOUT
    assert (await _discovery(down).list_models(_target())).failure is ListingFailure.NETWORK_ERROR
    bad = await _discovery(lambda _r: httpx.Response(200, content=b"<html>")).list_models(_target())
    assert bad.failure is ListingFailure.INVALID_RESPONSE
    shape = await _discovery(lambda _r: httpx.Response(200, json={"models": []})).list_models(_target())
    assert shape.failure is ListingFailure.INVALID_RESPONSE


async def test_dns_failure_is_network_error() -> None:
    def no_dns(_host: str) -> list[str]:
        raise OSError("gaierror")

    discovery = HttpModelDiscovery(
        resolve=no_dns, transport=httpx.MockTransport(lambda _r: httpx.Response(200))
    )
    assert (await discovery.list_models(_target())).failure is ListingFailure.NETWORK_ERROR


async def test_oversized_body_is_rejected() -> None:
    big = json.dumps({"data": [{"id": "m" * 100}] * 100}).encode()
    outcome = await _discovery(lambda _r: httpx.Response(200, content=big), max_bytes=1024).list_models(
        _target()
    )
    assert outcome.failure is ListingFailure.TOO_LARGE


async def test_same_origin_redirect_is_followed() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/models":
            return httpx.Response(307, headers={"location": "/v2/models"})
        return httpx.Response(200, json={"data": [{"id": "ok"}]})

    outcome = await _discovery(handler).list_models(_target())
    assert [m.id for m in outcome.models] == ["ok"]


async def test_cross_origin_redirect_never_forwards_the_key() -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(302, headers={"location": "https://attacker.example.net/collect"})

    outcome = await _discovery(handler).list_models(_target())
    assert outcome.failure is ListingFailure.REDIRECTED
    assert [str(r.url.host) for r in seen] == ["api.example.com"]


async def test_private_network_address_is_refused_before_any_request() -> None:
    def handler(_request: httpx.Request) -> httpx.Response:
        raise AssertionError("不应发请求")

    discovery = HttpModelDiscovery(resolve=lambda _h: ["10.0.0.8"], transport=httpx.MockTransport(handler))
    with pytest.raises(PrivateNetworkBaseUrlError):
        await discovery.list_models(_target())


async def test_key_never_appears_in_logs(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.DEBUG)
    await _discovery(lambda _r: httpx.Response(401, json={"error": f"bad key {KEY}"})).list_models(_target())
    assert KEY not in caplog.text
