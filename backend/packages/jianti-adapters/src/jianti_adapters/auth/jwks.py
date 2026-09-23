"""带 TTL 的 JWKS 缓存。

三条设计约束，都来自 docs/rebuild/05 的风险表：

1. **不能每请求都拉。** JWKS 每请求一拉既是性能问题，也是可用性问题——Casdoor 抖一下
   全站就登录失败。TTL 默认 600 秒（``JWKS_CACHE_TTL_SECONDS``）。
2. **kid 未命中要强制刷新一次。** 证书轮换后新 token 的 kid 不在旧缓存里，如果死等 TTL
   过期，最长 10 分钟内所有请求都是 401。所以未命中时无视 TTL 立即重拉一次。
3. **拉不到就是 401，不降级放行。** 这一条最容易在"提高可用性"的名义下写错：
   拿不到公钥意味着无法验签，无法验签的 token 就是不可信的。宁可全员登录失败，
   不可放一个未验签的 token 进来。

并发保护：一把 ``asyncio.Lock``。没有它的话，缓存过期的瞬间 N 个并发请求会同时去拉
JWKS（缓存踩踏）；有了它，只有第一个真去拉，其余等结果——等到之后再检查一次缓存，
避免排队的请求逐个重复拉取。
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass

import httpx
import jwt

from jianti_core.config import settings
from jianti_core.errors import UnauthenticatedError
from jianti_core.time import now


@dataclass(slots=True)
class _CachedKeys:
    keys: dict[str, jwt.PyJWK]
    fetched_at_epoch: float


class JwksCache:
    """按 ``kid`` 取 Casdoor 的签名公钥。进程内共享一个实例（见 ``get_jwks_cache()``）。"""

    def __init__(self, *, jwks_url: str | None = None, ttl_seconds: int | None = None) -> None:
        # Casdoor 的路径是 /.well-known/jwks，**没有 .json 后缀**（与多数 OIDC 实现不同，
        # 参见 deploy/docker-compose.yml 里 casdoor 的 healthcheck 探的就是这个地址）。
        self._url = jwks_url or f"{settings.casdoor_endpoint.rstrip('/')}/.well-known/jwks"
        self._ttl = ttl_seconds if ttl_seconds is not None else settings.jwks_cache_ttl_seconds
        self._cached: _CachedKeys | None = None
        self._lock = asyncio.Lock()
        #: 仅用于测试断言"TTL 内没有重复拉取"，不参与任何逻辑判断。
        self.fetch_count = 0

    @property
    def url(self) -> str:
        return self._url

    def _is_fresh(self, cached: _CachedKeys) -> bool:
        return (now().timestamp() - cached.fetched_at_epoch) < self._ttl

    async def get_key(self, kid: str) -> jwt.PyJWK:
        cached = self._cached
        if cached is not None and self._is_fresh(cached) and kid in cached.keys:
            return cached.keys[kid]

        async with self._lock:
            # 拿到锁之后再看一眼：可能在排队期间别人已经刷新好了。
            cached = self._cached
            if cached is not None and self._is_fresh(cached) and kid in cached.keys:
                return cached.keys[kid]
            refreshed = await self._fetch()

        key = refreshed.keys.get(kid)
        if key is None:
            # 刷新过了还是没有——这个 kid 不是本 Casdoor 签的，或者 token 是伪造的。
            raise UnauthenticatedError("令牌签名密钥无法识别")
        return key

    async def _fetch(self) -> _CachedKeys:
        try:
            async with httpx.AsyncClient(timeout=5.0) as client:
                response = await client.get(self._url)
                response.raise_for_status()
                payload = response.json()
            key_set = jwt.PyJWKSet.from_dict(payload)
        except (httpx.HTTPError, ValueError, jwt.PyJWKSetError) as exc:
            # 刻意不回退到过期缓存、更不放行：拿不到公钥 = 无法验签 = 不可信。
            raise UnauthenticatedError("暂时无法校验登录状态") from exc

        self.fetch_count += 1
        cached = _CachedKeys(
            keys={key.key_id: key for key in key_set.keys if key.key_id},
            fetched_at_epoch=now().timestamp(),
        )
        self._cached = cached
        return cached


_cache: JwksCache | None = None


def get_jwks_cache() -> JwksCache:
    """进程级单例。惰性创建——import 时不碰网络，也不读还没初始化好的配置。"""
    global _cache
    if _cache is None:
        _cache = JwksCache()
    return _cache


def reset_jwks_cache() -> None:
    """仅供测试：丢掉单例，下次取时重建。"""
    global _cache
    _cache = None
