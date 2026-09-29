"""``/models``：租户域模型配置的 6 个真实端点。覆盖：platform scope 只读可见、创建

platform scope 被拒、跨租户/别人的 personal 行 404、``/models/default`` 字面量路径不被
``{profile_id}`` 吞掉、响应体永不含密文/IV、校管 vs 教师的可管理性差异。
"""

from __future__ import annotations

from uuid import uuid4

from httpx import AsyncClient

from jianti_adapters.db.models.billing import ModelProfile
from jianti_adapters.models.config import load_model_gateway_config
from jianti_adapters.models.fake import ScriptedModel
from jianti_adapters.models.secret_box import encrypt_secret
from jianti_api.deps import model
from jianti_api.main import app
from jianti_core.types import PLATFORM_TENANT_ID
from jianti_domains.model_calls import ModelProfileScope, ModelProtocol, TokenUsage
from jianti_domains.ports import ModelCallResult
from tests.api.conftest import MintTokenFn, SeededTeacher


def _auth_headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def _seed_profile(
    session_factory,
    *,
    tenant_id,
    scope: ModelProfileScope,
    display_name: str = "测试模型",
    created_by=None,
    enabled: bool = True,
) -> ModelProfile:
    config = load_model_gateway_config()
    ciphertext, iv = encrypt_secret("sk-test-secret-value", config)
    async with session_factory() as session:
        row = ModelProfile(
            tenant_id=tenant_id,
            display_name=display_name,
            provider=ModelProtocol.ANTHROPIC_MESSAGES,
            scope=scope,
            base_url="https://example.com/v1",
            model="claude",
            api_key_ciphertext=ciphertext,
            api_key_iv=iv,
            api_key_mask="sk-***alue",
            enabled=enabled,
            created_by=created_by,
        )
        session.add(row)
        await session.commit()
        await session.refresh(row)
        return row


async def test_list_includes_platform_scope_readonly(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, session_factory
) -> None:
    tenant_id = seeded_teacher.home_tenant.id
    await _seed_profile(session_factory, tenant_id=tenant_id, scope=ModelProfileScope.TENANT)
    await _seed_profile(session_factory, tenant_id=PLATFORM_TENANT_ID, scope=ModelProfileScope.PLATFORM)

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get("/models", headers=_auth_headers(token))

    assert response.status_code == 200
    body = response.json()
    assert len(body["items"]) == 2
    platform_item = next(i for i in body["items"] if i["scope"] == "platform")
    assert platform_item["canManage"] is False


async def test_response_never_contains_ciphertext_or_iv(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, session_factory
) -> None:
    tenant_id = seeded_teacher.home_tenant.id
    await _seed_profile(session_factory, tenant_id=tenant_id, scope=ModelProfileScope.TENANT)
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get("/models", headers=_auth_headers(token))
    raw_text = response.text
    assert "apiKeyCiphertext" not in raw_text
    assert "apiKeyIv" not in raw_text
    assert "sk-test-secret-value" not in raw_text


async def test_teacher_cannot_create_platform_scope(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        "/models",
        headers=_auth_headers(token),
        json={
            "displayName": "越权配置",
            "provider": "anthropic-messages",
            "scope": "platform",
            "baseUrl": "https://example.com/v1",
            "model": "claude",
            "apiKey": "sk-whatever",
        },
    )
    assert response.status_code == 422


async def test_teacher_can_create_personal_scope(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        "/models",
        headers=_auth_headers(token),
        json={
            "displayName": "我的个人配置",
            "provider": "anthropic-messages",
            "scope": "personal",
            "baseUrl": "https://example.com/v1",
            "model": "claude",
            "apiKey": "sk-whatever",
        },
    )
    assert response.status_code == 201
    body = response.json()
    assert body["scope"] == "personal"
    assert body["canManage"] is True
    assert body["apiKeyMask"] is not None


async def test_teacher_cannot_create_tenant_scope(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    """教师是"个人级"——校级配置不归他管，创建路径上也不该给他这个选项。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        "/models",
        headers=_auth_headers(token),
        json={
            "displayName": "越权校级配置",
            "provider": "anthropic-messages",
            "scope": "tenant",
            "baseUrl": "https://example.com/v1",
            "model": "claude",
            "apiKey": "sk-whatever",
        },
    )
    assert response.status_code == 422


async def test_school_admin_can_create_tenant_scope(
    client: AsyncClient, mint_token: MintTokenFn, seeded_school_admin
) -> None:
    token = mint_token(sub=seeded_school_admin.casdoor_id)
    response = await client.post(
        "/models",
        headers=_auth_headers(token),
        json={
            "displayName": "校级默认视觉模型",
            "provider": "anthropic-messages",
            "scope": "tenant",
            "baseUrl": "https://example.com/v1",
            "model": "claude",
            "apiKey": "sk-whatever",
        },
    )
    assert response.status_code == 201


async def test_school_admin_cannot_manage_another_teachers_personal_profile(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_school_admin,
    session_factory,
) -> None:
    """核心不变量：校级权限不是"全校所有个人配置都能改"。"""
    row = await _seed_profile(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        scope=ModelProfileScope.PERSONAL,
        created_by=seeded_teacher.user.id,
    )
    token = mint_token(sub=seeded_school_admin.casdoor_id)
    response = await client.patch(
        f"/models/{row.id}", headers=_auth_headers(token), json={"displayName": "改名"}
    )
    assert response.status_code == 404


async def test_teacher_cannot_manage_another_teachers_personal_profile(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_second_teacher,
    session_factory,
) -> None:
    row = await _seed_profile(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        scope=ModelProfileScope.PERSONAL,
        created_by=seeded_teacher.user.id,
    )
    token = mint_token(sub=seeded_second_teacher.casdoor_id)
    response = await client.delete(f"/models/{row.id}", headers=_auth_headers(token))
    assert response.status_code == 404


async def test_cross_tenant_profile_is_not_found(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, session_factory
) -> None:
    other_profile = await _seed_profile(
        session_factory, tenant_id=seeded_teacher.other_tenant.id, scope=ModelProfileScope.TENANT
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(f"/models/{other_profile.id}/test", headers=_auth_headers(token))
    # GET 不是这个端点的方法（test 是 POST），但即便用 POST 也该确认路径命中的是
    # {profile_id} 而不是别的字面量分支——用 PATCH 更直接地确认跨租户 404。
    patch_response = await client.patch(
        f"/models/{other_profile.id}", headers=_auth_headers(token), json={"displayName": "x"}
    )
    assert patch_response.status_code == 404
    assert response.status_code in (404, 405)


async def test_default_literal_path_is_not_swallowed_by_profile_id_route(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_school_admin,
    session_factory,
) -> None:
    """``PUT /models/default`` 必须命中字面量路由，不能被 ``/models/{profile_id}``

    误吞——若路由声明顺序错了，``"default"`` 会被当成一个 UUID 去解析，产出一个
    误导性的 422 而不是命中真正的处理器。
    """
    profile = await _seed_profile(
        session_factory, tenant_id=seeded_teacher.home_tenant.id, scope=ModelProfileScope.TENANT
    )
    # 全校默认只有校管能设（docs/rebuild/10c §2.4）。
    token = mint_token(sub=seeded_school_admin.casdoor_id)
    response = await client.put(
        "/models/default", headers=_auth_headers(token), json={"profileId": str(profile.id)}
    )
    assert response.status_code == 200
    assert response.json()["profileId"] == str(profile.id)


async def test_set_default_rejects_profile_outside_visible_set(
    client: AsyncClient, mint_token: MintTokenFn, seeded_school_admin
) -> None:
    token = mint_token(sub=seeded_school_admin.casdoor_id)
    response = await client.put(
        "/models/default", headers=_auth_headers(token), json={"profileId": str(uuid4())}
    )
    assert response.status_code == 404


async def test_delete_returns_204(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, session_factory
) -> None:
    """教师是"个人级"——用自己的 personal 配置测删除，不是 tenant scope（那个他管不了，

    见 ``test_teacher_cannot_manage_another_teachers_personal_profile`` 隔壁的不变量）。
    """
    profile = await _seed_profile(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        scope=ModelProfileScope.PERSONAL,
        created_by=seeded_teacher.user.id,
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.delete(f"/models/{profile.id}", headers=_auth_headers(token))
    assert response.status_code == 204


async def test_connection_test_goes_through_metered_model_and_records_usage(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, session_factory
) -> None:
    """连接测试必须走 ``Depends(model)``（``MeteredModel``），不是裸网关——这条测试

    通过覆盖 ``model`` 依赖为一个记录调用次数的 ``ScriptedModel`` 来确认这一点。
    """
    profile = await _seed_profile(
        session_factory, tenant_id=seeded_teacher.home_tenant.id, scope=ModelProfileScope.PERSONAL,
        created_by=seeded_teacher.user.id,
    )
    scripted = ScriptedModel(
        result=ModelCallResult(
            text='{"ok": true, "text": "TEST 42"}',
            usage=TokenUsage(input_tokens=10, output_tokens=5),
            profile_id=profile.id,
            model="claude",
        )
    )
    app.dependency_overrides[model] = lambda: scripted
    try:
        token = mint_token(sub=seeded_teacher.user.casdoor_id)
        response = await client.post(f"/models/{profile.id}/test", headers=_auth_headers(token))
    finally:
        app.dependency_overrides.pop(model, None)

    assert response.status_code == 200
    body = response.json()
    assert body["ok"] is True
    assert len(scripted.calls) == 1


async def test_teacher_cannot_test_platform_scope_profile(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, session_factory
) -> None:
    """不能让任意教师用平台的 Key 无限点"测试连接"烧 token。"""
    platform_profile = await _seed_profile(
        session_factory, tenant_id=PLATFORM_TENANT_ID, scope=ModelProfileScope.PLATFORM
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(f"/models/{platform_profile.id}/test", headers=_auth_headers(token))
    assert response.status_code == 404


async def test_list_order_is_stable_after_a_profile_is_updated(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, session_factory
) -> None:
    """列表按创建先后排：一行被 UPDATE（测试连接写回状态、启停）后不能换位置——否则模型配置页的
    卡片会跳动，老师接着点下一张的「测试连接」点到的是刚测过的那张。"""
    first = await _seed_profile(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        scope=ModelProfileScope.PERSONAL,
        display_name="模型一",
        created_by=seeded_teacher.user.id,
    )
    second = await _seed_profile(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        scope=ModelProfileScope.PERSONAL,
        display_name="模型二",
        created_by=seeded_teacher.user.id,
    )
    async with session_factory() as session:
        row = await session.get(ModelProfile, first.id)
        assert row is not None
        row.enabled = False
        await session.commit()

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get("/models", headers=_auth_headers(token))

    assert response.status_code == 200
    assert [item["id"] for item in response.json()["items"]] == [str(first.id), str(second.id)]
