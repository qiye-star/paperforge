"""``POST /auth/logout``：退出登录后浏览器要能回到本站，不能停在 Casdoor 的 JSON 页上。

13 阶段真实栈验收：之前登出地址只带 ``post_logout_redirect_uri``、不带 ``id_token_hint``——Casdoor 的
``Logout()`` 这时只清自己的会话、回一段 ``{"status":"ok"}``，不做重定向，浏览器卡在 Casdoor 上。Casdoor 把
``id_token_hint`` 当 access token 查自己的令牌表，并且只重定向到该应用登记过的回调地址。所以：

- 前端把内存里的 access token 作为 ``idTokenHint`` 交上来 → 登出地址带上它、``state``，回跳到这个端的回调页；
- 没有 hint → ``logoutUrl = null``，前端直接回本站首页（宁可 Casdoor 会话还在，也不把用户送去卡住的页面）。
"""

from __future__ import annotations

from urllib.parse import parse_qs, urlparse

import pytest
from httpx import AsyncClient

from jianti_adapters.auth import oidc
from jianti_adapters.auth.discovery import OidcEndpoints
from jianti_core.config import settings

_END_SESSION = "https://casdoor.example/api/logout"


class _StubDiscovery:
    def __init__(self, end_session: str | None) -> None:
        self._endpoints = OidcEndpoints(
            issuer="https://casdoor.example",
            authorization_endpoint="https://casdoor.example/login/oauth/authorize",
            token_endpoint="https://casdoor.example/api/login/oauth/access_token",  # noqa: S106 -- 端点地址，不是密码
            end_session_endpoint=end_session,
        )

    async def get(self) -> OidcEndpoints:
        return self._endpoints


@pytest.fixture
def end_session(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(oidc, "get_discovery", lambda: _StubDiscovery(_END_SESSION))
    monkeypatch.setattr(settings, "app_base_url", "http://localhost")
    monkeypatch.setattr(settings, "casdoor_client_id_student", "student-client")
    monkeypatch.setattr(settings, "casdoor_client_id_teacher", "teacher-client")


@pytest.mark.usefixtures("end_session")
async def test_logout_with_hint_redirects_back_to_the_apps_registered_callback(client: AsyncClient) -> None:
    response = await client.post("/auth/logout", json={"app": "student", "idTokenHint": "tok-abc"})

    assert response.status_code == 200
    url = urlparse(response.json()["logoutUrl"])
    assert f"{url.scheme}://{url.netloc}{url.path}" == _END_SESSION
    query = parse_qs(url.query)
    assert query["id_token_hint"] == ["tok-abc"]
    assert query["post_logout_redirect_uri"] == ["http://localhost/student/auth/callback"]
    assert query["state"] == [oidc.LOGOUT_STATE]


@pytest.mark.usefixtures("end_session")
async def test_logout_uses_each_apps_own_callback(client: AsyncClient) -> None:
    response = await client.post("/auth/logout", json={"app": "teacher", "idTokenHint": "tok-abc"})

    query = parse_qs(urlparse(response.json()["logoutUrl"]).query)
    assert query["post_logout_redirect_uri"] == ["http://localhost/auth/callback"]


@pytest.mark.usefixtures("end_session")
async def test_logout_without_hint_does_not_send_the_browser_to_casdoor(client: AsyncClient) -> None:
    response = await client.post("/auth/logout", json={"app": "student"})

    assert response.status_code == 200
    assert response.json()["logoutUrl"] is None


@pytest.mark.usefixtures("end_session")
async def test_logout_clears_the_refresh_cookie(client: AsyncClient) -> None:
    response = await client.post("/auth/logout", json={"app": "student", "idTokenHint": "tok-abc"})

    cookies = response.headers.get_list("set-cookie")
    assert any(c.startswith("jianti_refresh_student=") and "Max-Age=0" in c for c in cookies)


async def test_provider_without_end_session_endpoint_returns_null(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(oidc, "get_discovery", lambda: _StubDiscovery(None))

    response = await client.post("/auth/logout", json={"app": "student", "idTokenHint": "tok-abc"})

    assert response.json()["logoutUrl"] is None
