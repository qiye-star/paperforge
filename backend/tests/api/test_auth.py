"""端到端鉴权链路：httpx ASGI 直打 FastAPI app，验证 docs/rebuild/05 验收清单里

能用 HTTP 状态码直接判定的那几条——无 token 401、伪造 token 401、跨租户 404、
业务池打运营端点 404、运营池打运营端点 200（并且真的读到了数据）。
"""

from __future__ import annotations

from uuid import uuid4

from httpx import AsyncClient

from tests.api.conftest import OPS_AUD, OPS_ORG, MintTokenFn, SeededTeacher


async def test_no_token_is_unauthenticated(client: AsyncClient) -> None:
    response = await client.get("/auth/me")
    assert response.status_code == 401
    assert response.json()["code"] == "unauthenticated"


async def test_malformed_authorization_header_is_unauthenticated(client: AsyncClient) -> None:
    response = await client.get("/auth/me", headers={"Authorization": "not-a-bearer-token"})
    assert response.status_code == 401


async def test_forged_token_is_unauthenticated(client: AsyncClient) -> None:
    """随手拼一个三段式假 token（不是任何私钥签的）——必须在验签这一步就被拦下。"""
    forged = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJhdHRhY2tlciJ9."
    response = await client.get("/auth/me", headers={"Authorization": f"Bearer {forged}"})
    assert response.status_code == 401


async def test_expired_token_is_unauthenticated(client: AsyncClient, mint_token: MintTokenFn) -> None:
    token = mint_token(expired=True)
    response = await client.get("/auth/me", headers={"Authorization": f"Bearer {token}"})
    assert response.status_code == 401


async def test_valid_token_without_local_user_row_is_unauthenticated(
    client: AsyncClient, mint_token: MintTokenFn
) -> None:
    """token 验签通过，但从没 exchange 过、本地没有镜像行——不是「查无此租户」的 404，

    是「你还没登录同步过」的 401，两者含义不同：前者是权限问题，后者是状态问题。
    """
    token = mint_token(sub="u-never-synced")
    response = await client.get("/auth/me", headers={"Authorization": f"Bearer {token}"})
    assert response.status_code == 401


async def test_me_returns_user_and_memberships(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get("/auth/me", headers={"Authorization": f"Bearer {token}"})
    assert response.status_code == 200
    body = response.json()
    assert body["user"]["displayName"] == "示例教师"
    assert [t["tenantId"] for t in body["tenants"]] == [str(seeded_teacher.home_tenant.id)]


async def test_x_tenant_id_does_not_affect_endpoints_that_skip_current_tenant(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    """``/auth/me`` 不经过 ``current_tenant`` 依赖，所以带什么样的 ``X-Tenant-Id`` 都不影响它——

    这条测试划清边界：``X-Tenant-Id`` 的校验只发生在真正声明了 ``current_tenant``/
    ``require(action)`` 依赖的端点上。跨租户 404 本身的验证见 ``test_deps.py::
    test_current_tenant_rejects_foreign_tenant_id``——05 阶段还没有业务端点可供
    HTTP 层面直接验证这条，直接测依赖函数比借一个语义不符的端点更诚实。
    """
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(
        "/auth/me",
        headers={"Authorization": f"Bearer {token}", "X-Tenant-Id": str(seeded_teacher.other_tenant.id)},
    )
    assert response.status_code == 200
    body = response.json()
    assert [t["tenantId"] for t in body["tenants"]] == [str(seeded_teacher.home_tenant.id)]


async def test_random_tenant_id_on_platform_probe_does_not_leak_existence(
    client: AsyncClient, mint_token: MintTokenFn
) -> None:
    """业务池 token 打 /platform/*：require_ops 在到达任何租户判定之前就先 404。"""
    token = mint_token(organization="jianti-biz", audience="jianti-teacher")
    response = await client.get(
        "/platform/tenants",
        headers={"Authorization": f"Bearer {token}", "X-Tenant-Id": str(uuid4())},
    )
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_biz_pool_token_on_ops_endpoint_is_not_found(
    client: AsyncClient, mint_token: MintTokenFn
) -> None:
    token = mint_token(organization="jianti-biz", audience="jianti-teacher")
    response = await client.get("/platform/tenants", headers={"Authorization": f"Bearer {token}"})
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_ops_pool_token_can_access_ops_endpoint(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    """运营池 token 能访问运营端点，且真的读到了库里的租户数据（不是空壳 200）。"""
    token = mint_token(sub="u-ops-admin", organization=OPS_ORG, audience=OPS_AUD)
    response = await client.get("/platform/tenants", headers={"Authorization": f"Bearer {token}"})
    assert response.status_code == 200
    names = {row["name"] for row in response.json()["items"]}
    assert {"示例一中", "示例二中"} <= names
