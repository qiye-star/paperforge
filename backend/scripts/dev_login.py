#!/usr/bin/env python3
"""开发用无头登录：走一遍真实的 PKCE + Casdoor 登录 API，拿到本系统签发的 access token。

用途：
1. 05 阶段的实跑验收——不必每次都在浏览器里手点用户名密码，也不用应付 Casdoor
   自己那个 React 登录页在自动化工具下偶尔吞掉输入事件的问题（真实浏览器手动操作不受影响，
   只是自动化点击/输入这条路径不稳定）。
2. `jianti-admin seed-demo` 需要真实的 casdoor sub——用这个脚本登录一次，
   从返回的 access token 里解码出 `sub`，再喂给 seed-demo。
3. 后续阶段（06+）写集成测试/验收脚本时，可以直接 import 这个模块的 `login()` 函数复用。

**不是**给生产环境用的东西——用户名密码直接摆在命令行参数里，仅供开发机手动调用。

用法::

    uv run python scripts/dev_login.py --app teacher --username teacher-demo --password 'Passw0rd!'
    uv run python scripts/dev_login.py --app admin-ops --username ops-admin --password 'Passw0rd!' \
        --base-url http://127.0.0.1
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import json
import secrets
import sys
from dataclasses import dataclass
from urllib.parse import urlencode

import httpx

APP_ORG: dict[str, str] = {
    "teacher": "jianti-biz",
    "student": "jianti-biz",
    "admin": "jianti-biz",
    "admin-ops": "jianti-ops",
}
APP_CALLBACK_PATH: dict[str, str] = {
    "teacher": "/auth/callback",
    "student": "/student/auth/callback",
    "admin": "/admin/auth/callback",
    "admin-ops": "/admin/auth/callback",
}


@dataclass(frozen=True, slots=True)
class LoginResult:
    access_token: str
    expires_in: int
    user: dict[str, object]
    tenants: list[dict[str, object]]

    @property
    def casdoor_sub(self) -> str:
        """从 access token 的 payload 里解码出 sub——不验签，仅用于展示，本脚本本来就是

        通过受信任的本地 Casdoor + 本系统后端拿到的 token，不需要在客户端侧再验一遍。
        """
        payload_b64 = self.access_token.split(".")[1]
        padded = payload_b64 + "=" * (-len(payload_b64) % 4)
        payload = json.loads(base64.urlsafe_b64decode(padded))
        return str(payload["sub"])


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


async def login(
    *,
    app: str,
    username: str,
    password: str,
    base_url: str,
    casdoor_public_endpoint: str,
    client_id: str,
) -> LoginResult:
    if app not in APP_ORG:
        raise ValueError(f"未知的 app：{app}，可选 {sorted(APP_ORG)}")

    code_verifier = _b64url(secrets.token_bytes(64))
    code_challenge = _b64url(hashlib.sha256(code_verifier.encode()).digest())
    state = _b64url(secrets.token_bytes(24))
    redirect_uri = base_url.rstrip("/") + APP_CALLBACK_PATH[app]

    async with httpx.AsyncClient(timeout=10.0) as client:
        # 第一步：走 Casdoor 自己的登录 API 拿授权码。真实浏览器走的是同一个端点，
        # 只是多了一层 React UI；这里直接打 API，等价但不受前端渲染时序影响。
        query = urlencode(
            {
                "clientId": client_id,
                "responseType": "code",
                "redirectUri": redirect_uri,
                "scope": "openid profile email",
                "state": state,
                "code_challenge": code_challenge,
                "code_challenge_method": "S256",
            }
        )
        login_response = await client.post(
            f"{casdoor_public_endpoint.rstrip('/')}/api/login?{query}",
            json={
                "application": client_id,
                "organization": APP_ORG[app],
                "username": username,
                "password": password,
                "autoSignin": True,
                "type": "code",
            },
        )
        login_response.raise_for_status()
        payload = login_response.json()
        if payload.get("status") != "ok":
            raise RuntimeError(f"Casdoor 登录失败：{payload}")
        code = str(payload["data"])

        # 第二步：把授权码交给本系统后端，走真实的 /auth/exchange（client_secret 在那里）。
        exchange_response = await client.post(
            f"{base_url.rstrip('/')}/api/auth/exchange",
            json={
                "app": app,
                "code": code,
                "codeVerifier": code_verifier,
                "redirectUri": redirect_uri,
            },
        )
        exchange_response.raise_for_status()
        result = exchange_response.json()

    return LoginResult(
        access_token=result["accessToken"],
        expires_in=result["expiresIn"],
        user=result["user"],
        tenants=result["tenants"],
    )


def _default_client_id(app: str) -> str:
    return {"admin-ops": "jianti-admin-ops"}.get(app, f"jianti-{app}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--app", required=True, choices=sorted(APP_ORG))
    parser.add_argument("--username", required=True)
    parser.add_argument("--password", required=True)
    parser.add_argument("--base-url", default="http://127.0.0.1", help="本系统对外地址（经 nginx）")
    parser.add_argument(
        "--casdoor-public-endpoint", default="http://localhost:18100", help="Casdoor 浏览器可达地址"
    )
    parser.add_argument("--client-id", default=None, help="默认按 --app 推导（jianti-<app>）")
    args = parser.parse_args(argv)

    result = asyncio.run(
        login(
            app=args.app,
            username=args.username,
            password=args.password,
            base_url=args.base_url,
            casdoor_public_endpoint=args.casdoor_public_endpoint,
            client_id=args.client_id or _default_client_id(args.app),
        )
    )

    print(f"casdoor_sub: {result.casdoor_sub}")
    print(f"access_token: {result.access_token}")
    print(f"expires_in: {result.expires_in}")
    print(f"user: {json.dumps(result.user, ensure_ascii=False)}")
    print(f"tenants: {json.dumps(result.tenants, ensure_ascii=False)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
