"""OIDC discovery 文档的 TTL 缓存。

为什么不把 Casdoor 的几个端点路径硬编码进来：``end_session_endpoint``（登出）的路径在
Casdoor 各版本间并不稳定，而授权端点还要交给浏览器跳转。与其猜，不如读它自己公布的
``/.well-known/openid-configuration``——这是 OIDC 规范要求每个 provider 都提供的。

顺带白拿一个很有价值的自检：discovery 里的 ``issuer`` 必须与 ``CASDOOR_ISSUER`` 逐字相同。
这两者不一致是本阶段**最可能发生的配置事故**——compose 里 casdoor 的 ``origin`` 改了而
``.env`` 没跟着改，表现是「登录流程一切正常，但每个 API 请求都 401」，极难从现象倒推。
在这里一撞就能拿到一条说清楚问题的错误。

JWKS 不走 discovery，仍用固定路径（见 jwks.py 的注释）——那个路径已被 compose 的
healthcheck 证明可用，多绕一次 discovery 只是多一个故障点。

## 一个实测踩到的坑：discovery 文档里的地址全部是"浏览器地址"，不能直接拿来发服务端请求

Casdoor 的 ``/.well-known/openid-configuration`` 里每一个端点 URL 都基于它自己的
``origin`` 配置项拼出来——**跟你是用哪个地址去请求 discovery 无关**。本项目里
``origin=http://localhost:18100``（docker-compose.yml，给浏览器跳转用），即使这里的
``_Discovery`` 用容器内网地址 ``http://casdoor:8000`` 去拉 discovery，拿回来的
``token_endpoint`` 依然是 ``http://localhost:18100/...``。

`token_endpoint` 是后端拿 client_secret 去换 token 的地方（``oidc.py::exchange_code``），
这是一次**服务端到服务端**的调用；如果直接拿 discovery 给的地址去请求，容器里的
``localhost`` 指向容器自己而不是宿主机，会连接失败（实测现象：授权码拿到了、回调也处理了，
`/auth/exchange` 却 500，容器日志显示 discovery 成功但换 token 阶段连不上）。

所以这里按"谁来消费这个 URL"分别改写 origin：`authorization_endpoint` 与
`end_session_endpoint` 是浏览器要跳转过去的，改写成 ``CASDOOR_PUBLIC_ENDPOINT``；
`token_endpoint` 是后端自己发请求，改写成 ``CASDOOR_ENDPOINT``（容器内网地址）。
只换 scheme+host，保留 Casdoor 给的路径——路径才是真正"不稳定、不该硬编码"的部分。
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from urllib.parse import urlsplit, urlunsplit

import httpx

from jianti_core.config import settings
from jianti_core.errors import JiantiError
from jianti_core.time import now


@dataclass(frozen=True, slots=True)
class OidcEndpoints:
    issuer: str
    authorization_endpoint: str
    token_endpoint: str
    end_session_endpoint: str | None


def _rebase_origin(url: str, new_origin: str) -> str:
    """把 ``url`` 的 scheme+host 换成 ``new_origin`` 的，其余（path/query/fragment）不动。"""
    path_parts = urlsplit(url)
    origin_parts = urlsplit(new_origin)
    return urlunsplit(
        (origin_parts.scheme, origin_parts.netloc, path_parts.path, path_parts.query, path_parts.fragment)
    )


class _Discovery:
    def __init__(self, *, base_url: str | None = None, ttl_seconds: int | None = None) -> None:
        self._url = f"{(base_url or settings.casdoor_endpoint).rstrip('/')}/.well-known/openid-configuration"
        self._ttl = ttl_seconds if ttl_seconds is not None else settings.jwks_cache_ttl_seconds
        self._cached: tuple[OidcEndpoints, float] | None = None
        self._lock = asyncio.Lock()
        self.fetch_count = 0

    async def get(self) -> OidcEndpoints:
        cached = self._cached
        if cached is not None and (now().timestamp() - cached[1]) < self._ttl:
            return cached[0]
        async with self._lock:
            cached = self._cached
            if cached is not None and (now().timestamp() - cached[1]) < self._ttl:
                return cached[0]
            endpoints = await self._fetch()
            self._cached = (endpoints, now().timestamp())
            return endpoints

    async def _fetch(self) -> OidcEndpoints:
        try:
            async with httpx.AsyncClient(timeout=5.0) as client:
                response = await client.get(self._url)
                response.raise_for_status()
                doc = response.json()
        except (httpx.HTTPError, ValueError) as exc:
            raise JiantiError("登录服务暂时不可用") from exc

        self.fetch_count += 1
        issuer = str(doc.get("issuer", ""))
        if issuer != settings.casdoor_issuer:
            raise JiantiError(
                "Casdoor 的 issuer 与 CASDOOR_ISSUER 配置不一致，登录将无法通过校验",
                discoveredIssuer=issuer,
                configuredIssuer=settings.casdoor_issuer,
            )
        end_session_endpoint = doc.get("end_session_endpoint")
        public_origin = settings.casdoor_public_endpoint
        return OidcEndpoints(
            issuer=issuer,
            authorization_endpoint=_rebase_origin(str(doc["authorization_endpoint"]), public_origin),
            token_endpoint=_rebase_origin(str(doc["token_endpoint"]), settings.casdoor_endpoint),
            end_session_endpoint=(
                _rebase_origin(str(end_session_endpoint), public_origin) if end_session_endpoint else None
            ),
        )


_discovery: _Discovery | None = None


def get_discovery() -> _Discovery:
    global _discovery
    if _discovery is None:
        _discovery = _Discovery()
    return _discovery


def reset_discovery() -> None:
    """仅供测试。"""
    global _discovery
    _discovery = None
