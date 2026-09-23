"""与 Casdoor 的 token 端点打交道：授权码换 token、refresh token 换 token、拼登出地址。

**为什么换 token 这一步在后端而不在 SPA 里**（docs/rebuild/05 §3.2）：``client_secret``
只能存在后端。SPA 是公开客户端，任何塞进它的密钥都等于公开。前端负责 PKCE 那一半
（``code_verifier`` 自始至终不离开浏览器），后端负责 ``client_secret`` 那一半，两边合起来
才换得到 token。

**``redirect_uri`` 必须白名单校验**，见 apps.py 的 ``allowed_redirect_uris()``。
它由前端传来（OIDC 要求授权请求与令牌请求里的值逐字一致），不校验就等于允许把授权码
换到任意地址去。
"""

from __future__ import annotations

from dataclasses import dataclass
from urllib.parse import urlencode

import httpx

from jianti_adapters.auth.apps import CasdoorApp, allowed_redirect_uris
from jianti_adapters.auth.discovery import get_discovery
from jianti_core.errors import JiantiError, UnauthenticatedError


@dataclass(frozen=True, slots=True)
class TokenResponse:
    access_token: str
    expires_in: int
    refresh_token: str | None
    id_token: str | None


async def exchange_code(
    app: CasdoorApp,
    *,
    code: str,
    code_verifier: str,
    redirect_uri: str,
) -> TokenResponse:
    """授权码 + PKCE verifier + client_secret → token。"""
    allowed = allowed_redirect_uris(app)
    if redirect_uri not in allowed:
        # 不回显 allowed 列表：那等于告诉探测者哪些地址是可用的跳板。
        raise UnauthenticatedError("回调地址不在允许范围内")

    return await _post_token(
        {
            "grant_type": "authorization_code",
            "client_id": app.client_id,
            "client_secret": app.client_secret,
            "code": code,
            "code_verifier": code_verifier,
            "redirect_uri": redirect_uri,
        }
    )


async def refresh_tokens(app: CasdoorApp, *, refresh_token: str) -> TokenResponse:
    """用 refresh token 换一组新 token。

    Casdoor 的 refresh 走的是**另一个端点**（``/api/login/oauth/refresh_token``），
    不是 discovery 里那个 ``token_endpoint``——它的 token_endpoint 只认
    ``grant_type=authorization_code``。这是 Casdoor 与 OAuth 2.0 规范的一处偏离，
    所以这里从 token_endpoint 推导出兄弟路径，而不是复用它。
    """
    endpoints = await get_discovery().get()
    url = endpoints.token_endpoint.rsplit("/", 1)[0] + "/refresh_token"
    return await _post_token(
        {
            "grant_type": "refresh_token",
            "client_id": app.client_id,
            "client_secret": app.client_secret,
            "refresh_token": refresh_token,
            "scope": "openid profile email",
        },
        url=url,
    )


async def _post_token(form: dict[str, str], *, url: str | None = None) -> TokenResponse:
    target = url or (await get_discovery().get()).token_endpoint
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            response = await client.post(target, data=form)
    except httpx.HTTPError as exc:
        raise JiantiError("登录服务暂时不可用") from exc

    try:
        payload = response.json()
    except ValueError as exc:
        raise JiantiError("登录服务返回了无法解析的响应") from exc

    # Casdoor 对无效的 code / refresh_token 会返回 200 + {"error": ...}，
    # 光看状态码会把失败当成功，必须同时看 body。
    if response.status_code >= 400 or payload.get("error"):
        raise UnauthenticatedError("授权码无效或已过期")

    access_token = payload.get("access_token")
    if not access_token:
        raise UnauthenticatedError("授权码无效或已过期")

    return TokenResponse(
        access_token=str(access_token),
        expires_in=int(payload.get("expires_in") or 0),
        refresh_token=payload.get("refresh_token") or None,
        id_token=payload.get("id_token") or None,
    )


async def authorization_endpoint() -> str:
    return (await get_discovery().get()).authorization_endpoint


async def logout_url(*, id_token: str | None, post_logout_redirect_uri: str) -> str | None:
    """拼 Casdoor 的登出地址。provider 没公布 end_session_endpoint 时返回 None。

    返回 None 不是错误：本地会话（内存里的 access token + refresh cookie）已经被清掉，
    只是 Casdoor 那边的登录态还在，下次点登录会直接跳回来而不是重新输密码。
    调用方据此决定要不要把用户跳过去。
    """
    endpoints = await get_discovery().get()
    if not endpoints.end_session_endpoint:
        return None
    params = {"post_logout_redirect_uri": post_logout_redirect_uri}
    if id_token:
        params["id_token_hint"] = id_token
    return f"{endpoints.end_session_endpoint}?{urlencode(params)}"
