"""``jianti_adapters.auth.jwks.JwksCache``：TTL、kid 未命中强制刷新、失败不降级放行。

断网可跑——httpx 请求全部用 respx 拦截，不接触真实网络（backend/tests/CLAUDE.md 的
``unit/`` 约定）。
"""

from __future__ import annotations

import httpx
import pytest
import respx

from jianti_adapters.auth.jwks import JwksCache
from jianti_core.errors import UnauthenticatedError

from ._rsa_fixture import KID, jwks_document

_URL = "https://casdoor.test/.well-known/jwks"


@pytest.mark.respx(base_url="https://casdoor.test")
async def test_fetches_once_and_reuses_within_ttl(respx_mock: respx.MockRouter) -> None:
    route = respx_mock.get("/.well-known/jwks").mock(return_value=httpx.Response(200, json=jwks_document()))
    cache = JwksCache(jwks_url=_URL, ttl_seconds=600)

    key1 = await cache.get_key(KID)
    key2 = await cache.get_key(KID)

    assert key1.key_id == KID
    assert key2.key_id == KID
    assert route.call_count == 1, "TTL 内不应该重复拉取"
    assert cache.fetch_count == 1


@pytest.mark.respx(base_url="https://casdoor.test")
async def test_unknown_kid_forces_one_refresh_then_fails(respx_mock: respx.MockRouter) -> None:
    """kid 未命中：无视 TTL 强制刷新一次；刷新完还是没有就是 401，而不是再刷第二次。"""
    route = respx_mock.get("/.well-known/jwks").mock(return_value=httpx.Response(200, json=jwks_document()))
    cache = JwksCache(jwks_url=_URL, ttl_seconds=600)

    # 先用真实 kid 建立一次新鲜缓存。
    await cache.get_key(KID)
    assert route.call_count == 1

    with pytest.raises(UnauthenticatedError):
        await cache.get_key("some-other-kid")

    # 未命中触发了一次强制刷新（哪怕缓存仍在 TTL 内），但只刷这一次，不重试到死循环。
    assert route.call_count == 2
    assert cache.fetch_count == 2


@pytest.mark.respx(base_url="https://casdoor.test")
async def test_fetch_failure_raises_unauthenticated_not_a_silent_passthrough(
    respx_mock: respx.MockRouter,
) -> None:
    """JWKS 拉取失败（网络错误/非 2xx/坏 JSON）一律 401，绝不能降级成"跳过验签放行"。"""
    respx_mock.get("/.well-known/jwks").mock(return_value=httpx.Response(503))
    cache = JwksCache(jwks_url=_URL, ttl_seconds=600)

    with pytest.raises(UnauthenticatedError):
        await cache.get_key(KID)


@pytest.mark.respx(base_url="https://casdoor.test")
async def test_expired_ttl_refetches(respx_mock: respx.MockRouter) -> None:
    route = respx_mock.get("/.well-known/jwks").mock(return_value=httpx.Response(200, json=jwks_document()))
    cache = JwksCache(jwks_url=_URL, ttl_seconds=0)  # 立即过期

    await cache.get_key(KID)
    await cache.get_key(KID)

    assert route.call_count == 2
