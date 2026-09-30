"""``/platform/model-profiles``、``/platform/tenants/{id}/quotas``：业务池 token 打

这些端点一律 404（``require_ops`` 在 router 级挡住，不经过 ``current_tenant``）；运营池
token 能正常增删改查（阶段 14 起不再有契约占位端点）。
"""

from __future__ import annotations

from uuid import uuid4

from httpx import AsyncClient

from tests.api.conftest import OPS_AUD, OPS_ORG, MintTokenFn, SeededTeacher


def _ops_token(mint_token: MintTokenFn) -> str:
    return mint_token(sub="u-ops-admin", organization=OPS_ORG, audience=OPS_AUD)


def _biz_token(mint_token: MintTokenFn) -> str:
    return mint_token(organization="jianti-biz", audience="jianti-teacher")


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


_BIZ_BLOCKED_REQUESTS: list[tuple[str, str]] = [
    ("GET", "/platform/model-profiles"),
    ("POST", "/platform/model-profiles"),
    ("PATCH", f"/platform/model-profiles/{uuid4()}"),
    ("DELETE", f"/platform/model-profiles/{uuid4()}"),
    ("POST", f"/platform/model-profiles/{uuid4()}/test"),
    ("POST", f"/platform/model-profiles/{uuid4()}/reprice"),
    ("GET", f"/platform/tenants/{uuid4()}/quotas"),
    ("PUT", f"/platform/tenants/{uuid4()}/quotas/month"),
    ("GET", "/platform/usage"),
    ("GET", "/platform/audit-logs"),
    # B3
    ("PUT", f"/platform/model-profiles/{uuid4()}/default"),
    ("GET", "/platform/models/presets"),
    ("POST", "/platform/models/discover"),
    ("GET", "/platform/quotas"),
    ("DELETE", f"/platform/tenants/{uuid4()}/quotas/month"),
    # 14 B1：租户生命周期（详见 test_platform_tenants.py）
    ("GET", "/platform/tenants"),
    ("POST", "/platform/tenants"),
    ("GET", f"/platform/tenants/{uuid4()}"),
    ("PATCH", f"/platform/tenants/{uuid4()}"),
    ("POST", f"/platform/tenants/{uuid4()}/disable"),
    ("POST", f"/platform/tenants/{uuid4()}/enable"),
    ("POST", f"/platform/tenants/{uuid4()}/soft-delete"),
    ("POST", f"/platform/tenants/{uuid4()}/restore"),
]


async def test_business_pool_token_gets_404_on_every_platform_model_endpoint(
    client: AsyncClient, mint_token: MintTokenFn
) -> None:
    token = _biz_token(mint_token)
    for method, path in _BIZ_BLOCKED_REQUESTS:
        body: dict[str, object] | None = {} if method in ("POST", "PATCH", "PUT") else None
        response = await client.request(method, path, headers=_auth(token), json=body)
        assert response.status_code == 404, f"{method} {path} 应该 404，实际 {response.status_code}"
        assert response.json()["code"] == "not_found"


async def test_ops_pool_can_create_list_update_delete_platform_profile(
    client: AsyncClient, mint_token: MintTokenFn
) -> None:
    token = _ops_token(mint_token)

    create_response = await client.post(
        "/platform/model-profiles",
        headers=_auth(token),
        json={
            "displayName": "平台默认视觉模型",
            "provider": "anthropic-messages",
            "baseUrl": "https://example.com/v1",
            "model": "claude",
            "apiKey": "sk-platform-key",
        },
    )
    assert create_response.status_code == 201
    body = create_response.json()
    assert body["scope"] == "platform"
    assert body["canManage"] is True
    profile_id = body["id"]

    list_response = await client.get("/platform/model-profiles", headers=_auth(token))
    assert list_response.status_code == 200
    assert any(item["id"] == profile_id for item in list_response.json()["items"])

    update_response = await client.patch(
        f"/platform/model-profiles/{profile_id}",
        headers=_auth(token),
        json={"displayName": "改名后的平台模型"},
    )
    assert update_response.status_code == 200
    assert update_response.json()["displayName"] == "改名后的平台模型"

    delete_response = await client.delete(f"/platform/model-profiles/{profile_id}", headers=_auth(token))
    assert delete_response.status_code == 204

    missing_response = await client.patch(
        f"/platform/model-profiles/{profile_id}", headers=_auth(token), json={"displayName": "x"}
    )
    assert missing_response.status_code == 404


async def test_ops_pool_can_upsert_and_list_tenant_quota(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = _ops_token(mint_token)
    tenant_id = seeded_teacher.home_tenant.id

    upsert_response = await client.put(
        f"/platform/tenants/{tenant_id}/quotas/month",
        headers=_auth(token),
        json={"maxPages": 500, "onExceed": "block"},
    )
    assert upsert_response.status_code == 200
    body = upsert_response.json()
    assert body["period"] == "month"
    assert body["maxPages"] == 500
    # reset_at 服务端算，客户端没传任何值就已经有一个具体日期。
    assert body["resetAt"] is not None

    list_response = await client.get(f"/platform/tenants/{tenant_id}/quotas", headers=_auth(token))
    assert list_response.status_code == 200
    assert len(list_response.json()["items"]) == 1

    # 再次 upsert 同一个 period——应该更新同一行，不是插入第二行。
    second_upsert = await client.put(
        f"/platform/tenants/{tenant_id}/quotas/month",
        headers=_auth(token),
        json={"maxPages": 1000, "onExceed": "warn"},
    )
    assert second_upsert.status_code == 200
    assert second_upsert.json()["maxPages"] == 1000

    list_again = await client.get(f"/platform/tenants/{tenant_id}/quotas", headers=_auth(token))
    assert len(list_again.json()["items"]) == 1


async def test_upsert_quota_for_nonexistent_tenant_is_not_found(
    client: AsyncClient, mint_token: MintTokenFn
) -> None:
    token = _ops_token(mint_token)
    response = await client.put(
        f"/platform/tenants/{uuid4()}/quotas/month",
        headers=_auth(token),
        json={"maxPages": 100},
    )
    assert response.status_code == 404


_BIZ_BLOCKED_REQUESTS += [
    ("GET", "/platform/users"),
    ("POST", f"/platform/users/{uuid4()}/disable"),
    ("POST", f"/platform/users/{uuid4()}/enable"),
]
_BIZ_BLOCKED_REQUESTS.append(("GET", "/platform/health"))  # 阶段 14 B5
_BIZ_BLOCKED_REQUESTS.append(("GET", "/platform/tag-catalog"))  # 阶段 14 D2
_BIZ_BLOCKED_REQUESTS.append(("POST", "/platform/tag-catalog"))
_BIZ_BLOCKED_REQUESTS.append(("PATCH", f"/platform/tag-catalog/{uuid4()}"))
_BIZ_BLOCKED_REQUESTS.append(("DELETE", f"/platform/tag-catalog/{uuid4()}"))
_BIZ_BLOCKED_REQUESTS += [  # 阶段 14 D1：平台公共题库
    ("GET", "/platform/school-questions"),
    ("POST", "/platform/public-questions/adopt"),
    ("GET", "/platform/public-questions"),
    ("GET", f"/platform/public-questions/{uuid4()}"),
    ("PATCH", f"/platform/public-questions/{uuid4()}"),
    ("POST", f"/platform/public-questions/{uuid4()}/takedown"),
    ("POST", f"/platform/public-questions/{uuid4()}/republish"),
]
_BIZ_BLOCKED_REQUESTS += [  # 阶段 14 D3：预设版本化
    ("GET", "/platform/paper-presets"),
    ("POST", "/platform/paper-presets/zhongkao_math/versions"),
    ("PATCH", "/platform/paper-presets/zhongkao_math/versions/1"),
    ("POST", "/platform/paper-presets/zhongkao_math/versions/1/publish"),
    ("POST", "/platform/paper-presets/zhongkao_math/versions/1/retire"),
]
_BIZ_BLOCKED_REQUESTS.append(("GET", f"/platform/tenants/{uuid4()}/people"))  # 阶段 14 R2
_BIZ_BLOCKED_REQUESTS.append(("GET", f"/platform/school-questions/{uuid4()}"))  # 阶段 14 R3
_BIZ_BLOCKED_REQUESTS.append(("POST", f"/platform/users/{uuid4()}/reset-password"))  # 阶段 14 R1
