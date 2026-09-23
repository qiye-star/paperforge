"""``jianti_adapters.auth.discovery``：OIDC discovery 端点按消费者改写 origin。

回归用例，对应一次实测踩到的坑：Casdoor 的 discovery 文档里每个端点都基于它自己的
``origin`` 配置拼出来（``http://localhost:18100`，给浏览器用），跟请求 discovery 时
用的是哪个地址无关——哪怕后端是从容器内网地址 ``http://casdoor:8000`` 去拉的。

如果直接把 discovery 给的 ``token_endpoint`` 拿去发服务端请求（授权码换 token），
容器里的 ``localhost`` 指向容器自己，会连接失败——现象是「授权码拿到了、回调也处理了，
``/auth/exchange`` 却 500」，从日志看 discovery 成功、只有换 token 那一步失败，
很容易被误判成 Casdoor 本身的问题。断网可跑，httpx 请求全部用 respx 拦截。
"""

from __future__ import annotations

import httpx
import pytest
import respx

from jianti_adapters.auth.discovery import _Discovery
from jianti_core.config import settings
from jianti_core.errors import JiantiError

_INTERNAL_URL = "http://casdoor:8000"
_PUBLIC_URL = "http://localhost:18100"


def _discovery_document(*, issuer: str = _PUBLIC_URL) -> dict[str, object]:
    """Casdoor 的真实响应形状：所有端点都基于它自己配置的 origin（这里恒为 _PUBLIC_URL），

    与请求这份文档时用的 base_url 无关——测试里特意用 _INTERNAL_URL 去拉，验证的正是
    "即使从内网地址拉，返回值仍然是公网地址，需要按消费者改写"这条。
    """
    return {
        "issuer": issuer,
        "authorization_endpoint": f"{_PUBLIC_URL}/login/oauth/authorize",
        "token_endpoint": f"{_PUBLIC_URL}/api/login/oauth/access_token",
        "end_session_endpoint": f"{_PUBLIC_URL}/api/logout",
    }


@pytest.fixture(autouse=True)
def _configure_settings(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, "casdoor_issuer", _PUBLIC_URL)
    monkeypatch.setattr(settings, "casdoor_endpoint", _INTERNAL_URL)
    monkeypatch.setattr(settings, "casdoor_public_endpoint", _PUBLIC_URL)


@pytest.mark.respx(base_url=_INTERNAL_URL)
async def test_token_endpoint_rebased_to_internal_origin(respx_mock: respx.MockRouter) -> None:
    """服务端到服务端调用的端点必须落在容器内网地址上——这是本次实测踩到的那个坑。"""
    respx_mock.get("/.well-known/openid-configuration").mock(
        return_value=httpx.Response(200, json=_discovery_document())
    )
    discovery = _Discovery(base_url=_INTERNAL_URL)

    endpoints = await discovery.get()

    assert endpoints.token_endpoint == f"{_INTERNAL_URL}/api/login/oauth/access_token"


@pytest.mark.respx(base_url=_INTERNAL_URL)
async def test_browser_facing_endpoints_stay_on_public_origin(respx_mock: respx.MockRouter) -> None:
    """浏览器要跳转过去的两个端点必须是公网地址，哪怕 discovery 是从内网地址拉的。"""
    respx_mock.get("/.well-known/openid-configuration").mock(
        return_value=httpx.Response(200, json=_discovery_document())
    )
    discovery = _Discovery(base_url=_INTERNAL_URL)

    endpoints = await discovery.get()

    assert endpoints.authorization_endpoint == f"{_PUBLIC_URL}/login/oauth/authorize"
    assert endpoints.end_session_endpoint == f"{_PUBLIC_URL}/api/logout"


@pytest.mark.respx(base_url=_INTERNAL_URL)
async def test_missing_end_session_endpoint_stays_none(respx_mock: respx.MockRouter) -> None:
    doc = _discovery_document()
    del doc["end_session_endpoint"]
    respx_mock.get("/.well-known/openid-configuration").mock(return_value=httpx.Response(200, json=doc))
    discovery = _Discovery(base_url=_INTERNAL_URL)

    endpoints = await discovery.get()

    assert endpoints.end_session_endpoint is None


@pytest.mark.respx(base_url=_INTERNAL_URL)
async def test_issuer_mismatch_raises_with_both_values_in_extra(respx_mock: respx.MockRouter) -> None:
    """discovery 的 issuer 与 CASDOOR_ISSUER 不一致——最容易发生的配置事故，必须早炸而不是

    留到某次 JWT 校验莫名其妙全部 401 时才被发现。
    """
    respx_mock.get("/.well-known/openid-configuration").mock(
        return_value=httpx.Response(200, json=_discovery_document(issuer="http://stale-issuer.example"))
    )
    discovery = _Discovery(base_url=_INTERNAL_URL)

    with pytest.raises(JiantiError) as excinfo:
        await discovery.get()

    assert excinfo.value.extra == {
        "discoveredIssuer": "http://stale-issuer.example",
        "configuredIssuer": _PUBLIC_URL,
    }


@pytest.mark.respx(base_url=_INTERNAL_URL)
async def test_caches_within_ttl(respx_mock: respx.MockRouter) -> None:
    route = respx_mock.get("/.well-known/openid-configuration").mock(
        return_value=httpx.Response(200, json=_discovery_document())
    )
    discovery = _Discovery(base_url=_INTERNAL_URL, ttl_seconds=600)

    await discovery.get()
    await discovery.get()

    assert route.call_count == 1
    assert discovery.fetch_count == 1


@pytest.mark.respx(base_url=_INTERNAL_URL)
async def test_fetch_failure_raises_jianti_error(respx_mock: respx.MockRouter) -> None:
    respx_mock.get("/.well-known/openid-configuration").mock(return_value=httpx.Response(503))
    discovery = _Discovery(base_url=_INTERNAL_URL)

    with pytest.raises(JiantiError):
        await discovery.get()
