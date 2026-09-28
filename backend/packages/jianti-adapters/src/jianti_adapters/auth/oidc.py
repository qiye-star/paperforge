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
from typing import Final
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


#: 登出回跳时带回来的 ``state``。前端回调页（``@jianti/api-client`` 的 ``callback.ts::LOGOUT_STATE``）
#: 认出它就知道这是「登出回来」而不是一次登录回调——两边字面值必须一致。
LOGOUT_STATE: Final[str] = "jianti-logout"


async def logout_url(*, id_token: str | None, post_logout_redirect_uri: str) -> str | None:
    """拼 Casdoor 的登出地址（OIDC RP-Initiated Logout）。返回 None 表示「不要把浏览器送去 Casdoor」。

    Casdoor 的 ``Logout()`` 只有在同时带着 ``id_token_hint`` 时才会重定向回 ``post_logout_redirect_uri``
    （它把 hint 当 access token 查自己的令牌表，并且只放行该应用登记过的回调地址）；缺了 hint 就只清掉
    Casdoor 会话、回一段 ``{"status":"ok"}``——浏览器卡在那个 JSON 页上（13 阶段真实栈验收）。所以：

    - 没有 hint，或 provider 没公布 end_session_endpoint → 返回 None。调用方只清本地会话、回本站首页；
      Casdoor 那边的登录态还在，下次登录会出现「以某账号继续」，可以选「登录其他账号」。
    - 有 hint → 带上 hint 与 ``state=LOGOUT_STATE``，回跳地址由调用方给（应当是该端登记过的回调页）。
    """
    if not id_token:
        return None
    endpoints = await get_discovery().get()
    if not endpoints.end_session_endpoint:
        return None
    params = {
        "id_token_hint": id_token,
        "post_logout_redirect_uri": post_logout_redirect_uri,
        "state": LOGOUT_STATE,
    }
    return f"{endpoints.end_session_endpoint}?{urlencode(params)}"
