"""阶段 14 收尾：管理端响应保密扫描。

对平台模型池的全部读写端点、``/platform/health``、``/platform/audit-logs``、``/school/members``、
邀请创建/列表的**序列化 JSON**做递归扫描：不得出现密钥/密文/IV/令牌哈希/口令类键；
唯一例外是创建响应里**文档化的一次性** ``initialPassword``。同时断言响应文本里没有明文密钥、
库里的密文与 IV。沿用 ``test_models.py::test_response_never_contains_ciphertext_or_iv`` 的思路，
只是把单点字符串包含换成了整棵 JSON 的键名扫描。
"""

from __future__ import annotations

from collections.abc import Iterator
from typing import Any
from uuid import UUID

import pytest
from httpx import AsyncClient, Response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

import jianti_api.routers.platform as platform_router
from jianti_adapters.auth.casdoor_admin import FakeCasdoorAdmin
from jianti_adapters.db.enums import UserPool, UserStatus
from jianti_adapters.db.models.billing import ModelProfile
from jianti_adapters.db.models.identity import User
from jianti_adapters.models.probe import ConnectionTestResult
from jianti_api.deps import get_casdoor_admin, health_redis
from jianti_api.main import app
from tests.api.conftest import OPS_AUD, OPS_ORG, MintTokenFn, SeededTeacher

pytestmark = pytest.mark.usefixtures("patch_session_scope")

PLAINTEXT_KEY = "sk-secrecy-sweep-plaintext-key"

#: 归一化（小写、去掉 ``_``/``-``）后不许出现的键名。
FORBIDDEN_KEYS = {"apikey", "apikeyciphertext", "ciphertext", "apikeyiv", "iv", "tokenhash", "password"}


def _walk_keys(node: Any, path: str = "$") -> Iterator[tuple[str, str]]:
    if isinstance(node, dict):
        for key, value in node.items():
            yield f"{path}.{key}", str(key)
            yield from _walk_keys(value, f"{path}.{key}")
    elif isinstance(node, list):
        for index, item in enumerate(node):
            yield from _walk_keys(item, f"{path}[{index}]")


def assert_no_secrets(response: Response, *, forbidden_values: tuple[str, ...] = ()) -> None:
    label = f"{response.request.method} {response.request.url.path} -> {response.status_code}"
    assert response.status_code < 400, f"{label}: {response.text[:200]}"
    if response.status_code == 204 or not response.content:
        return
    for where, key in _walk_keys(response.json()):
        normalized = key.lower().replace("_", "").replace("-", "")
        assert normalized not in FORBIDDEN_KEYS, f"{label}: 响应含敏感键 {where}"
    for value in (PLAINTEXT_KEY, *forbidden_values):
        assert value not in response.text, f"{label}: 响应含敏感值 {value[:8]}…"


@pytest.fixture(autouse=True)
def _fakes(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    class _Redis:
        async def ping(self) -> bool:
            return True

        async def get(self, name: str) -> str | None:
            return "1"

    async def _fake_test(gateway: Any, profile: Any) -> ConnectionTestResult:
        return ConnectionTestResult(ok=True, message="连接正常", usage=None)  # type: ignore[arg-type]

    app.dependency_overrides[get_casdoor_admin] = lambda: FakeCasdoorAdmin()
    app.dependency_overrides[health_redis] = lambda: _Redis()
    monkeypatch.setattr(platform_router, "run_connection_test", _fake_test)
    yield
    app.dependency_overrides.pop(get_casdoor_admin, None)
    app.dependency_overrides.pop(health_redis, None)


def _ops(mint_token: MintTokenFn) -> dict[str, str]:
    return {
        "Authorization": f"Bearer {mint_token(sub='u-ops-admin', organization=OPS_ORG, audience=OPS_AUD)}"
    }


async def _stored_secrets(session_factory: async_sessionmaker[AsyncSession]) -> tuple[str, ...]:
    async with session_factory() as session:
        rows = (await session.execute(select(ModelProfile))).scalars().all()
    values = [v for row in rows for v in (row.api_key_ciphertext, row.api_key_iv) if v]
    assert values, "夹具没有落下密文，扫描就是空转"
    return tuple(values)


async def test_platform_model_profile_endpoints_never_expose_secrets(
    client: AsyncClient, mint_token: MintTokenFn, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    headers = _ops(mint_token)

    created = await client.post(
        "/platform/model-profiles",
        headers=headers,
        json={
            "displayName": "扫描用模型",
            "provider": "anthropic-messages",
            "baseUrl": "https://example.com/v1",
            "model": "claude",
            "apiKey": PLAINTEXT_KEY,
        },
    )
    assert created.status_code == 201, created.text
    profile_id = created.json()["id"]
    stored = await _stored_secrets(session_factory)
    assert_no_secrets(created, forbidden_values=stored)

    responses = [
        await client.get("/platform/model-profiles", headers=headers),
        await client.patch(
            f"/platform/model-profiles/{profile_id}",
            headers=headers,
            json={"displayName": "改名", "apiKey": PLAINTEXT_KEY + "-rotated"},
        ),
        await client.put(f"/platform/model-profiles/{profile_id}/default", headers=headers),
        await client.post(f"/platform/model-profiles/{profile_id}/test", headers=headers),
        await client.post(f"/platform/model-profiles/{profile_id}/reprice", headers=headers, json={}),
        await client.get("/platform/models/presets", headers=headers),
        await client.get("/platform/usage", params={"month": "2026-07"}, headers=headers),
        await client.get("/platform/quotas", headers=headers),
        await client.delete(f"/platform/model-profiles/{profile_id}", headers=headers),
    ]
    stored = (*stored, PLAINTEXT_KEY + "-rotated")
    for response in responses:
        assert_no_secrets(response, forbidden_values=stored)


async def test_platform_health_audit_and_users_never_expose_secrets(
    client: AsyncClient, mint_token: MintTokenFn, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    headers = _ops(mint_token)
    await client.post(
        "/platform/model-profiles",
        headers=headers,
        json={
            "displayName": "扫描用模型",
            "provider": "anthropic-messages",
            "baseUrl": "https://example.com/v1",
            "model": "claude",
            "apiKey": PLAINTEXT_KEY,
        },
    )
    stored = await _stored_secrets(session_factory)
    for path in ("/platform/health", "/platform/audit-logs", "/platform/users", "/platform/tenants"):
        assert_no_secrets(await client.get(path, headers=headers), forbidden_values=stored)


async def test_school_members_and_invitations_never_expose_secrets(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
) -> None:
    headers = {"Authorization": f"Bearer {mint_token(sub=seeded_school_admin.casdoor_id)}"}

    members = await client.get("/school/members", headers=headers)
    assert members.status_code == 200
    assert members.json()["items"], "夹具没有成员，扫描就是空转"
    assert_no_secrets(members)

    created = await client.post(
        "/school/invitations", headers=headers, json={"email": "sweep@example.com", "role": "teacher"}
    )
    assert created.status_code == 201, created.text
    body = created.json()
    # 文档化的一次性口令：创建响应里有、且只在这里有。
    assert isinstance(body["initialPassword"], str)
    invitation_id = body["invitation"]["id"]
    # 只放行 initialPassword 这一个键，其余照常扫。
    stripped = {k: v for k, v in body.items() if k != "initialPassword"}
    for where, key in _walk_keys(stripped):
        assert key.lower().replace("_", "").replace("-", "") not in FORBIDDEN_KEYS, where
    assert "token" not in body["invitation"]

    for path in ("/school/invitations", "/school/invitations?status=all", "/school/audit-logs"):
        listed = await client.get(path, headers=headers)
        assert_no_secrets(listed)
        # 明文口令不许出现在任何后续读取里（含审计日志）。
        assert body["initialPassword"] not in listed.text, path
    assert UUID(invitation_id)

    # 学校审计日志同样不带任何一次性口令/令牌哈希。
    audit = await client.get("/school/audit-logs", headers=headers)
    assert audit.status_code == 200
    assert_no_secrets(audit)


async def test_platform_tenant_creation_only_exposes_documented_initial_password(
    client: AsyncClient, mint_token: MintTokenFn
) -> None:
    headers = _ops(mint_token)
    created = await client.post(
        "/platform/tenants",
        headers=headers,
        json={"name": "保密扫描学校", "kind": "school", "adminEmail": "owner@sweep.test"},
    )
    assert created.status_code == 201, created.text
    body = created.json()
    assert isinstance(body["initialPassword"], str)
    stripped = {k: v for k, v in body.items() if k != "initialPassword"}
    for where, key in _walk_keys(stripped):
        assert key.lower().replace("_", "").replace("-", "") not in FORBIDDEN_KEYS, where
    # 之后任何读取都不再带出口令。
    for path in (f"/platform/tenants/{body['tenant']['id']}", "/platform/tenants", "/platform/audit-logs"):
        response = await client.get(path, headers=headers)
        assert_no_secrets(response)
        assert body["initialPassword"] not in response.text, path


async def test_password_reset_only_exposes_documented_initial_password(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    async with session_factory() as session:
        session.add(
            User(
                casdoor_id="u-ops-admin",
                email="ops@example.com",
                display_name="示例运营",
                pool=UserPool.OPS,
                status=UserStatus.ACTIVE,
            )
        )
        await session.commit()
    fake = FakeCasdoorAdmin()
    fake.users[("jianti-biz", "teacher-demo")] = {
        "id": seeded_teacher.user.casdoor_id,
        "email": seeded_teacher.user.email,
        "display_name": "示例教师",
        "forbidden": False,
    }
    app.dependency_overrides[get_casdoor_admin] = lambda: fake
    ops = _ops(mint_token)
    school = {"Authorization": f"Bearer {mint_token(sub=seeded_school_admin.casdoor_id)}"}

    passwords: list[str] = []
    for path, headers in (
        (f"/platform/users/{seeded_teacher.user.id}/reset-password", ops),
        (f"/school/members/{seeded_teacher.user.id}/reset-password", school),
    ):
        response = await client.post(path, headers=headers)
        assert response.status_code == 200, response.text
        body = response.json()
        assert set(body) == {"userId", "initialPassword"}
        assert response.headers["cache-control"] == "no-store"
        passwords.append(body["initialPassword"])

    # 之后任何读取（含两处审计日志、用户目录、成员列表）都不带出明文密码。
    for path, headers in (
        ("/platform/audit-logs", ops),
        ("/platform/users", ops),
        ("/school/audit-logs", school),
        ("/school/members", school),
    ):
        response = await client.get(path, headers=headers)
        assert_no_secrets(response, forbidden_values=tuple(passwords))
