"""Casdoor 管理 API 客户端（阶段 14 A4，docs/plan/14 R3/R9）。

- 认证：管理应用的 client credentials，走 query 参数 ``clientId``/``clientSecret``（Casdoor 约定）。
  **query 里带密钥意味着 URL 本身敏感**：httpx 的 INFO 日志会打印完整 URL，
  ``jianti_core.logging.configure_logging`` 已给 ``httpx``/``httpcore`` 挂了脱敏过滤器；
  这里也绝不把 URL / 响应体放进异常消息或 ``extra``。
- 基址只取 ``settings.casdoor_endpoint``，不接受调用方传入的 URL（SSRF 白名单 = 一个地址）。
- 失败一律映射成 ``CasdoorAdminError``（502）；未配置凭据见 ``UnconfiguredCasdoorAdmin``（503）。
- ``FakeCasdoorAdmin`` 是内存实现，记录调用，供各阶段测试使用。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Final
from uuid import uuid4

import httpx

from jianti_core.errors import CasdoorAdminError, CasdoorAdminUnavailableError, InvalidCurrentPasswordError
from jianti_domains.identity.ports import CasdoorUserRef

_TIMEOUT_SECONDS: Final = 10.0


class CasdoorAdminClient:
    def __init__(
        self,
        *,
        base_url: str,
        client_id: str,
        client_secret: str,
        timeout: float = _TIMEOUT_SECONDS,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._base_url = base_url.rstrip("/")
        self._client_id = client_id
        self._client_secret = client_secret
        self._timeout = timeout
        self._transport = transport

    def __repr__(self) -> str:  # 防止密钥经 repr 进日志
        return f"CasdoorAdminClient(base_url={self._base_url!r})"

    async def _call(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, str] | None = None,
        json: dict[str, Any] | None = None,
        data: dict[str, str] | None = None,
    ) -> Any:
        query = {"clientId": self._client_id, "clientSecret": self._client_secret, **(params or {})}
        try:
            async with httpx.AsyncClient(
                base_url=self._base_url, timeout=self._timeout, transport=self._transport
            ) as client:
                response = await client.request(method, path, params=query, json=json, data=data)
        except httpx.HTTPError as exc:
            # 不带 str(exc)：httpx 异常文本里可能含完整 URL（含 clientSecret）。
            raise CasdoorAdminError(reason=type(exc).__name__) from None

        if response.status_code >= 400:
            raise CasdoorAdminError(upstream_status=response.status_code)
        try:
            payload = response.json()
        except ValueError:
            raise CasdoorAdminError(reason="invalid_json") from None
        if isinstance(payload, dict) and payload.get("status") == "error":
            # msg 可能回显请求片段，只写固定的 reason，不透出原文。
            raise CasdoorAdminError(reason="upstream_error")
        return payload

    @staticmethod
    def _data(payload: Any) -> Any:
        """新版返回 ``{"status","data"}`` 信封；个别版本直接返回用户对象。"""
        if isinstance(payload, dict) and "status" in payload:
            return payload.get("data")
        return payload

    async def _get_user(self, params: dict[str, str]) -> dict[str, Any] | None:
        data = self._data(await self._call("GET", "/api/get-user", params=params))
        if not isinstance(data, dict) or not data.get("name"):
            return None
        return data

    @staticmethod
    def _ref(user: dict[str, Any]) -> CasdoorUserRef:
        casdoor_id = user.get("id")
        if not casdoor_id:
            raise CasdoorAdminError(reason="missing_user_id")
        return CasdoorUserRef(casdoor_id=str(casdoor_id), username=str(user["name"]))

    async def create_user(
        self,
        *,
        organization: str,
        username: str,
        display_name: str,
        email: str,
        password: str,
    ) -> CasdoorUserRef:
        body = {
            "owner": organization,
            "name": username,
            "displayName": display_name,
            "email": email,
            "password": password,
            "type": "normal-user",
            "isForbidden": False,
            "isDeleted": False,
        }
        await self._call("POST", "/api/add-user", json=body)
        # add-user 不返回新用户的 id（token 的 sub），回读一次。
        created = await self._get_user({"id": f"{organization}/{username}"})
        if created is None:
            raise CasdoorAdminError(reason="user_not_found_after_create")
        return self._ref(created)

    async def find_user_by_email(self, organization: str, email: str) -> CasdoorUserRef | None:
        user = await self._get_user({"owner": organization, "email": email})
        return None if user is None else self._ref(user)

    async def find_user_by_id(self, organization: str, casdoor_id: str) -> CasdoorUserRef | None:
        user = await self._get_user({"userId": casdoor_id})
        # userId 查询不限组织：必须核对 owner，运营池 / 业务池的账号不许互相串门（R2）。
        if user is None or user.get("owner", organization) != organization:
            return None
        return self._ref(user)

    async def set_password(self, *, organization: str, username: str, new_password: str) -> None:
        # Casdoor 的 set-password 读 form 字段；oldPassword 留空表示管理员直接设置。
        # 密码只放请求体，绝不进 URL / 异常 / 日志。
        await self._call(
            "POST",
            "/api/set-password",
            data={
                "userOwner": organization,
                "userName": username,
                "oldPassword": "",
                "newPassword": new_password,
            },
        )

    async def change_password(
        self, *, organization: str, username: str, current_password: str, new_password: str
    ) -> None:
        # 同一个 set-password 接口：``oldPassword`` 非空时账号服务会先核对旧密码。
        # 密码只放请求体，绝不进 URL / 异常 / 日志。
        try:
            await self._call(
                "POST",
                "/api/set-password",
                data={
                    "userOwner": organization,
                    "userName": username,
                    "oldPassword": current_password,
                    "newPassword": new_password,
                },
            )
        except CasdoorAdminError as exc:
            # 业务层面的拒绝（200 + status=error，典型是旧密码不对）→ 422，让用户知道该检查什么；
            # 网络 / 非 2xx / 格式异常仍是 502，不冒充成"密码错"。
            if exc.extra.get("reason") == "upstream_error":
                raise InvalidCurrentPasswordError() from None
            raise

    async def find_user_by_username(self, organization: str, username: str) -> CasdoorUserRef | None:
        user = await self._get_user({"id": f"{organization}/{username}"})
        return None if user is None else self._ref(user)

    async def update_user(
        self, *, organization: str, username: str, email: str | None = None, display_name: str | None = None
    ) -> None:
        user_id = f"{organization}/{username}"
        user = await self._get_user({"id": user_id})
        if user is None:
            raise CasdoorAdminError(reason="user_not_found")
        if email is not None:
            user["email"] = email
        if display_name is not None:
            user["displayName"] = display_name
        await self._call("POST", "/api/update-user", params={"id": user_id}, json=user)

    async def set_forbidden(self, organization: str, username: str, forbidden: bool) -> None:
        user_id = f"{organization}/{username}"
        user = await self._get_user({"id": user_id})
        if user is None:
            raise CasdoorAdminError(reason="user_not_found")
        user["isForbidden"] = forbidden
        await self._call("POST", "/api/update-user", params={"id": user_id}, json=user)


class UnconfiguredCasdoorAdmin:
    """未配置管理凭据时 ``get_casdoor_admin()`` 返回的桩：任何调用都 503，绝不静默降级。"""

    async def create_user(
        self, *, organization: str, username: str, display_name: str, email: str, password: str
    ) -> CasdoorUserRef:
        raise CasdoorAdminUnavailableError()

    async def find_user_by_email(self, organization: str, email: str) -> CasdoorUserRef | None:
        raise CasdoorAdminUnavailableError()

    async def set_forbidden(self, organization: str, username: str, forbidden: bool) -> None:
        raise CasdoorAdminUnavailableError()

    async def find_user_by_id(self, organization: str, casdoor_id: str) -> CasdoorUserRef | None:
        raise CasdoorAdminUnavailableError()

    async def find_user_by_username(self, organization: str, username: str) -> CasdoorUserRef | None:
        raise CasdoorAdminUnavailableError()

    async def update_user(
        self, *, organization: str, username: str, email: str | None = None, display_name: str | None = None
    ) -> None:
        raise CasdoorAdminUnavailableError()

    async def set_password(self, *, organization: str, username: str, new_password: str) -> None:
        raise CasdoorAdminUnavailableError()

    async def change_password(
        self, *, organization: str, username: str, current_password: str, new_password: str
    ) -> None:
        raise CasdoorAdminUnavailableError()


@dataclass
class FakeCasdoorAdmin:
    """内存实现。``users`` 键 ``(organization, username)``；``calls`` 按序记录 ``(方法名, 关键字参数)``。"""

    users: dict[tuple[str, str], dict[str, Any]] = field(default_factory=dict)
    calls: list[tuple[str, dict[str, Any]]] = field(default_factory=list)
    #: 设成异常实例则下一次任意调用抛它（测试失败路径用）。
    fail_with: Exception | None = None

    def _maybe_fail(self) -> None:
        if self.fail_with is not None:
            raise self.fail_with

    async def create_user(
        self, *, organization: str, username: str, display_name: str, email: str, password: str
    ) -> CasdoorUserRef:
        self.calls.append(
            (
                "create_user",
                {
                    "organization": organization,
                    "username": username,
                    "display_name": display_name,
                    "email": email,
                    "password": password,
                },
            )
        )
        self._maybe_fail()
        if (organization, username) in self.users:
            raise CasdoorAdminError(reason="upstream_error")
        casdoor_id = str(uuid4())
        self.users[(organization, username)] = {
            "id": casdoor_id,
            "email": email,
            "display_name": display_name,
            "forbidden": False,
        }
        return CasdoorUserRef(casdoor_id=casdoor_id, username=username)

    async def find_user_by_email(self, organization: str, email: str) -> CasdoorUserRef | None:
        self.calls.append(("find_user_by_email", {"organization": organization, "email": email}))
        self._maybe_fail()
        for (org, username), user in self.users.items():
            if org == organization and str(user["email"]).lower() == email.lower():
                return CasdoorUserRef(casdoor_id=user["id"], username=username)
        return None

    async def set_forbidden(self, organization: str, username: str, forbidden: bool) -> None:
        self.calls.append(
            ("set_forbidden", {"organization": organization, "username": username, "forbidden": forbidden})
        )
        self._maybe_fail()
        user = self.users.get((organization, username))
        if user is None:
            raise CasdoorAdminError(reason="user_not_found")
        user["forbidden"] = forbidden

    async def find_user_by_id(self, organization: str, casdoor_id: str) -> CasdoorUserRef | None:
        self.calls.append(("find_user_by_id", {"organization": organization, "casdoor_id": casdoor_id}))
        self._maybe_fail()
        for (org, username), user in self.users.items():
            if org == organization and user["id"] == casdoor_id:
                return CasdoorUserRef(casdoor_id=user["id"], username=username)
        return None

    async def find_user_by_username(self, organization: str, username: str) -> CasdoorUserRef | None:
        self.calls.append(("find_user_by_username", {"organization": organization, "username": username}))
        self._maybe_fail()
        user = self.users.get((organization, username))
        return None if user is None else CasdoorUserRef(casdoor_id=user["id"], username=username)

    async def update_user(
        self, *, organization: str, username: str, email: str | None = None, display_name: str | None = None
    ) -> None:
        self.calls.append(
            (
                "update_user",
                {
                    "organization": organization,
                    "username": username,
                    "email": email,
                    "display_name": display_name,
                },
            )
        )
        self._maybe_fail()
        user = self.users.get((organization, username))
        if user is None:
            raise CasdoorAdminError(reason="user_not_found")
        if email is not None:
            user["email"] = email
        if display_name is not None:
            user["display_name"] = display_name

    async def set_password(self, *, organization: str, username: str, new_password: str) -> None:
        self.calls.append(
            (
                "set_password",
                {"organization": organization, "username": username, "new_password": new_password},
            )
        )
        self._maybe_fail()
        user = self.users.get((organization, username))
        if user is None:
            raise CasdoorAdminError(reason="user_not_found")
        user["password"] = new_password

    async def change_password(
        self, *, organization: str, username: str, current_password: str, new_password: str
    ) -> None:
        # 记录调用时不存两个密码明文，只记长度，避免测试断言 / 日志意外带出密码。
        self.calls.append(
            (
                "change_password",
                {
                    "organization": organization,
                    "username": username,
                    "current_len": len(current_password),
                    "new_password": new_password,
                },
            )
        )
        self._maybe_fail()
        user = self.users.get((organization, username))
        if user is None:
            raise CasdoorAdminError(reason="user_not_found")
        # 用户没有设过密码（测试里直接塞的用户）时不校验当前密码，只要设过就必须匹配。
        if "password" in user and user["password"] != current_password:
            raise InvalidCurrentPasswordError()
        user["password"] = new_password

    def calls_named(self, name: str) -> list[dict[str, Any]]:
        return [kwargs for call, kwargs in self.calls if call == name]
