"""docs/rebuild/10c 在 ``/models`` 上的新增与修复：模板、拉取模型列表、全校默认权限、重名 409、

PATCH 清空价格/改协议、DNS 解析失败 422、``presetId`` 反推。拉取列表的 HTTP 用假 ``ModelListingPort``
替掉——这里测的是路由的编排与安全边界，HTTP 细节在 ``tests/unit/test_model_discovery_http.py``。
"""

from __future__ import annotations

from collections.abc import Iterator

import pytest
from httpx import AsyncClient
from sqlalchemy import func, select

from jianti_adapters.db.models.billing import ModelProfile, TenantSettings, UsageRecord
from jianti_adapters.models.config import load_model_gateway_config
from jianti_adapters.models.secret_box import encrypt_secret
from jianti_api.deps import model_discovery
from jianti_api.main import app
from jianti_core.types import PLATFORM_TENANT_ID
from jianti_domains.billing.catalog import ListedModel, ListingFailure, ListingOutcome, ListStrategy
from jianti_domains.billing.ports import ListingTarget
from jianti_domains.model_calls import ModelProfileScope, ModelProtocol
from tests.api.conftest import MintTokenFn, SeededTeacher

SECRET = "sk-test-secret-value"  # noqa: S105 - 测试用假 Key


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def _seed(
    session_factory,
    *,
    tenant_id,
    scope: ModelProfileScope,
    created_by=None,
    display_name: str = "测试模型",
    base_url: str = "https://dashscope.aliyuncs.com/compatible-mode/v1",
    price: float | None = 1.5,
) -> ModelProfile:
    ciphertext, iv = encrypt_secret(SECRET, load_model_gateway_config())
    async with session_factory() as session:
        row = ModelProfile(
            tenant_id=tenant_id,
            display_name=display_name,
            provider=ModelProtocol.OPENAI_CHAT_COMPLETIONS,
            scope=scope,
            base_url=base_url,
            model="qwen-vl-max",
            api_key_ciphertext=ciphertext,
            api_key_iv=iv,
            api_key_mask="sk-***alue",
            created_by=created_by,
            input_price_per_million=price,
            output_price_per_million=price,
        )
        session.add(row)
        await session.commit()
        await session.refresh(row)
        return row


class FakeLister:
    def __init__(self, outcome: ListingOutcome) -> None:
        self.outcome = outcome
        self.targets: list[ListingTarget] = []

    async def list_models(self, target: ListingTarget) -> ListingOutcome:
        self.targets.append(target)
        return self.outcome


@pytest.fixture
def fake_lister() -> Iterator[FakeLister]:
    lister = FakeLister(
        ListingOutcome(attempted=True, models=(ListedModel(id="qwen-vl-max"), ListedModel(id="x")))
    )
    app.dependency_overrides[model_discovery] = lambda: lister
    yield lister
    app.dependency_overrides.pop(model_discovery, None)


# ── 模板 ──────────────────────────────────────────────────────────────────


async def test_presets_are_listed_with_rate_and_vision_counts(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    response = await client.get(
        "/models/presets", headers=_auth(mint_token(sub=seeded_teacher.user.casdoor_id))
    )
    assert response.status_code == 200
    body = response.json()
    ids = [item["id"] for item in body["items"]]
    assert {"openai", "anthropic", "dashscope", "volcengine", "ollama", "custom"} <= set(ids)
    dashscope = next(item for item in body["items"] if item["id"] == "dashscope")
    assert dashscope["visionModelCount"] > 0
    assert dashscope["listStrategy"] == "openai"
    assert body["usdToCnyRate"] == 7.2
    assert body["catalogFetchedAt"]


# ── 拉取模型列表：新配置（请求体里的 Key） ──────────────────────────────────


async def test_discover_enriches_live_list_from_catalog(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    fake_lister: FakeLister,
    session_factory,
) -> None:
    response = await client.post(
        "/models/discover",
        headers=_auth(mint_token(sub=seeded_teacher.user.casdoor_id)),
        json={
            "presetId": "dashscope",
            "provider": "openai-chat-completions",
            "baseUrl": "https://dashscope.aliyuncs.com/compatible-mode/v1/",
            "apiKey": SECRET,
        },
    )
    assert response.status_code == 200
    body = response.json()
    assert (body["listed"], body["warningCode"]) == (True, None)
    vl = next(item for item in body["items"] if item["id"] == "qwen-vl-max")
    assert (vl["vision"], vl["source"], vl["catalogMatched"]) == (True, "live", True)
    assert vl["inputPriceCny"] is not None
    unknown = next(item for item in body["items"] if item["id"] == "x")
    assert (unknown["vision"], unknown["catalogMatched"]) == (None, False)

    target = fake_lister.targets[0]
    assert target.base_url == "https://dashscope.aliyuncs.com/compatible-mode/v1"
    assert (target.strategy, target.api_key) == (ListStrategy.OPENAI, SECRET)
    assert SECRET not in response.text
    async with session_factory() as session:
        assert (await session.execute(select(func.count()).select_from(UsageRecord))).scalar_one() == 0


async def test_discover_falls_back_to_catalog_with_warning(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, fake_lister: FakeLister
) -> None:
    fake_lister.outcome = ListingOutcome(attempted=True, failure=ListingFailure.AUTH_FAILED)
    response = await client.post(
        "/models/discover",
        headers=_auth(mint_token(sub=seeded_teacher.user.casdoor_id)),
        json={"presetId": "volcengine", "provider": "openai-chat-completions",
              "baseUrl": "https://ark.cn-beijing.volces.com/api/v3", "apiKey": SECRET},
    )  # fmt: skip
    assert response.status_code == 200
    body = response.json()
    assert (body["listed"], body["warningCode"]) == (False, "list_auth_failed")
    assert body["items"] and {item["source"] for item in body["items"]} == {"catalog"}


async def test_discover_rejects_bad_input(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, fake_lister: FakeLister
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    insecure = await client.post(
        "/models/discover",
        headers=_auth(token),
        json={
            "provider": "openai-chat-completions",
            "baseUrl": "http://api.example.com/v1",
            "apiKey": SECRET,
        },
    )
    assert (insecure.status_code, insecure.json()["code"]) == (422, "model_base_url_insecure")
    unknown = await client.post(
        "/models/discover",
        headers=_auth(token),
        json={"presetId": "nope", "provider": "openai-chat-completions", "baseUrl": "https://a.example.com"},
    )
    assert (unknown.status_code, unknown.json()["code"]) == (422, "validation_failed")
    assert fake_lister.targets == []


# ── 拉取模型列表：已有配置（已存的 Key） ────────────────────────────────────


async def test_stored_key_discovery_uses_saved_key_and_base_url(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    fake_lister: FakeLister,
    session_factory,
) -> None:
    row = await _seed(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        scope=ModelProfileScope.PERSONAL,
        created_by=seeded_teacher.user.id,
    )
    response = await client.post(
        f"/models/{row.id}/discover", headers=_auth(mint_token(sub=seeded_teacher.user.casdoor_id))
    )
    assert response.status_code == 200
    assert fake_lister.targets[0].api_key == SECRET
    assert fake_lister.targets[0].base_url == row.base_url
    assert SECRET not in response.text


async def test_stored_key_discovery_is_404_for_other_teachers_and_platform(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_second_teacher,
    fake_lister: FakeLister,
    session_factory,
) -> None:
    mine = await _seed(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        scope=ModelProfileScope.PERSONAL,
        created_by=seeded_teacher.user.id,
    )
    platform = await _seed(session_factory, tenant_id=PLATFORM_TENANT_ID, scope=ModelProfileScope.PLATFORM)
    other = _auth(mint_token(sub=seeded_second_teacher.casdoor_id))
    assert (await client.post(f"/models/{mine.id}/discover", headers=other)).status_code == 404
    assert (await client.post(f"/models/{platform.id}/discover", headers=other)).status_code == 404
    assert fake_lister.targets == []


# ── 全校默认模型：只有校管、只能是本校共享/平台配置 ──────────────────────────


async def test_teacher_cannot_set_tenant_default(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, session_factory
) -> None:
    tenant = await _seed(
        session_factory, tenant_id=seeded_teacher.home_tenant.id, scope=ModelProfileScope.TENANT
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    for body in ({"profileId": str(tenant.id)}, {"profileId": None}):
        response = await client.put("/models/default", headers=_auth(token), json=body)
        assert response.status_code == 404


async def test_school_admin_default_rules(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_school_admin,
    session_factory,
) -> None:
    tenant_id = seeded_teacher.home_tenant.id
    tenant = await _seed(session_factory, tenant_id=tenant_id, scope=ModelProfileScope.TENANT)
    platform = await _seed(session_factory, tenant_id=PLATFORM_TENANT_ID, scope=ModelProfileScope.PLATFORM)
    own_personal = await _seed(
        session_factory,
        tenant_id=tenant_id,
        scope=ModelProfileScope.PERSONAL,
        created_by=seeded_school_admin.id,
    )
    teachers_personal = await _seed(
        session_factory,
        tenant_id=tenant_id,
        scope=ModelProfileScope.PERSONAL,
        created_by=seeded_teacher.user.id,
    )
    token = _auth(mint_token(sub=seeded_school_admin.casdoor_id))

    async def put(profile_id: object) -> tuple[int, str | None]:
        response = await client.put("/models/default", headers=token, json={"profileId": profile_id})
        return response.status_code, response.json().get("code")

    assert (await put(str(tenant.id)))[0] == 200
    assert (await put(str(platform.id)))[0] == 200
    assert await put(str(own_personal.id)) == (422, "validation_failed")
    assert (await put(str(teachers_personal.id)))[0] == 404
    assert (await put(None))[0] == 200


async def test_list_hides_a_stale_personal_tenant_default(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, session_factory
) -> None:
    """10c 之前教师能把全校默认设成自己的个人配置——存量数据对外一律视为未设置。"""
    personal = await _seed(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        scope=ModelProfileScope.PERSONAL,
        created_by=seeded_teacher.user.id,
    )
    async with session_factory() as session:
        session.add(
            TenantSettings(tenant_id=seeded_teacher.home_tenant.id, selected_model_profile_id=personal.id)
        )
        await session.commit()
    response = await client.get("/models", headers=_auth(mint_token(sub=seeded_teacher.user.casdoor_id)))
    assert response.json()["defaultProfileId"] is None


# ── 重名、PATCH 语义、DNS、presetId ──────────────────────────────────────────


def _create_body(**overrides: object) -> dict[str, object]:
    body: dict[str, object] = {
        "displayName": "千问 · qwen-vl-max",
        "provider": "openai-chat-completions",
        "scope": "personal",
        "baseUrl": "https://127.0.0.1:9/v1",
        "model": "qwen-vl-max",
        "apiKey": SECRET,
    }
    body.update(overrides)
    return body


async def test_duplicate_display_name_is_409_on_create_and_patch(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = _auth(mint_token(sub=seeded_teacher.user.casdoor_id))
    first = await client.post("/models", headers=token, json=_create_body())
    assert first.status_code == 201
    dup = await client.post("/models", headers=token, json=_create_body())
    assert (dup.status_code, dup.json()["code"]) == (409, "duplicate_name")

    second = await client.post("/models", headers=token, json=_create_body(displayName="另一个"))
    renamed = await client.patch(
        f"/models/{second.json()['id']}", headers=token, json={"displayName": "千问 · qwen-vl-max"}
    )
    assert (renamed.status_code, renamed.json()["code"]) == (409, "duplicate_name")


async def test_different_teachers_may_reuse_a_name(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, seeded_second_teacher
) -> None:
    for sub in (seeded_teacher.user.casdoor_id, seeded_second_teacher.casdoor_id):
        response = await client.post("/models", headers=_auth(mint_token(sub=sub)), json=_create_body())
        assert response.status_code == 201


async def test_patch_explicit_null_clears_prices_and_can_change_provider(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, session_factory
) -> None:
    row = await _seed(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        scope=ModelProfileScope.PERSONAL,
        created_by=seeded_teacher.user.id,
    )
    token = _auth(mint_token(sub=seeded_teacher.user.casdoor_id))
    untouched = await client.patch(f"/models/{row.id}", headers=token, json={"timeoutMs": 60000})
    assert untouched.json()["inputPricePerMillion"] == 1.5
    cleared = await client.patch(
        f"/models/{row.id}",
        headers=token,
        json={"inputPricePerMillion": None, "provider": "openai-responses"},
    )
    assert cleared.status_code == 200
    body = cleared.json()
    assert body["inputPricePerMillion"] is None
    assert body["outputPricePerMillion"] == 1.5
    assert body["provider"] == "openai-responses"


async def test_unresolvable_host_is_422_not_500(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    response = await client.post(
        "/models",
        headers=_auth(mint_token(sub=seeded_teacher.user.casdoor_id)),
        json=_create_body(baseUrl="https://no-such-host.invalid/v1"),
    )
    assert (response.status_code, response.json()["code"]) == (422, "model_base_url_invalid")


async def test_preset_id_is_inferred_from_base_url(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, session_factory
) -> None:
    await _seed(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        scope=ModelProfileScope.PERSONAL,
        created_by=seeded_teacher.user.id,
    )
    await _seed(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        scope=ModelProfileScope.PERSONAL,
        created_by=seeded_teacher.user.id,
        display_name="自定义",
        base_url="https://llm.example.com/v1",
    )
    items = (
        await client.get("/models", headers=_auth(mint_token(sub=seeded_teacher.user.casdoor_id)))
    ).json()["items"]
    assert {item["displayName"]: item["presetId"] for item in items} == {
        "测试模型": "dashscope",
        "自定义": None,
    }
