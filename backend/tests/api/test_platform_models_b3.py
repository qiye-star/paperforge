"""阶段 14 B3：平台默认模型、运营版模板/发现、历史用量重算、PATCH 价格清空与审计。"""

from __future__ import annotations

from collections.abc import Iterator
from datetime import timedelta
from uuid import UUID

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.models.billing import UsageRecord
from jianti_adapters.db.models.identity import AuditLog
from jianti_adapters.models.registry import resolve_profile
from jianti_api.deps import model_discovery
from jianti_api.main import app
from jianti_core.time import now
from jianti_domains.billing.catalog import ListedModel, ListingOutcome
from jianti_domains.billing.ports import ListingTarget
from jianti_domains.model_calls import ModelProfileScope, UsagePurpose
from tests.api.conftest import OPS_AUD, OPS_ORG, MintTokenFn, SeededTeacher

KEY = "sk-b3-super-secret-key"
MISSING_ID = "00000000-0000-0000-0000-000000000001"


def _auth(mint_token: MintTokenFn) -> dict[str, str]:
    token = mint_token(sub="u-ops-admin", organization=OPS_ORG, audience=OPS_AUD)
    return {"Authorization": f"Bearer {token}"}


async def _create(
    client: AsyncClient, headers: dict[str, str], name: str, **extra: object
) -> dict[str, object]:
    body = {
        "displayName": name,
        "provider": "openai-chat-completions",
        "baseUrl": "https://dashscope.aliyuncs.com/compatible-mode/v1/",
        "model": "qwen-vl-max",
        "apiKey": KEY,
        **extra,
    }
    response = await client.post("/platform/model-profiles", headers=headers, json=body)
    assert response.status_code == 201, response.text
    return response.json()


def _assert_no_secret(text: str) -> None:
    assert KEY not in text
    assert "ciphertext" not in text.lower()
    assert "apiKeyIv" not in text
    assert "api_key_iv" not in text


async def _audit_actions(session_factory: async_sessionmaker[AsyncSession]) -> list[str]:
    async with session_factory() as session:
        rows = (await session.execute(select(AuditLog.action).order_by(AuditLog.created_at))).scalars().all()
    return [str(a) for a in rows]


# ── 默认标记 ────────────────────────────────────────────────────────────


async def test_set_default_is_exclusive_and_drives_select_profile(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
) -> None:
    headers = _auth(mint_token)
    first = await _create(client, headers, "甲")
    second = await _create(client, headers, "乙")
    assert first["isDefault"] is False

    r1 = await client.put(f"/platform/model-profiles/{first['id']}/default", headers=headers)
    assert r1.status_code == 200
    assert r1.json()["isDefault"] is True
    r2 = await client.put(f"/platform/model-profiles/{second['id']}/default", headers=headers)
    assert r2.status_code == 200
    assert r2.json()["isDefault"] is True

    listing = (await client.get("/platform/model-profiles", headers=headers)).json()["items"]
    assert [item["displayName"] for item in listing if item["isDefault"]] == ["乙"]

    async with session_factory() as session:
        resolved = await resolve_profile(session, tenant_id=seeded_teacher.home_tenant.id)
        assert resolved.profile_id == UUID(str(second["id"]))

    actions = await _audit_actions(session_factory)
    assert actions.count("model_profile.set_default") == 2


async def test_set_default_rejects_disabled_and_unknown(client: AsyncClient, mint_token: MintTokenFn) -> None:
    headers = _auth(mint_token)
    created = await _create(client, headers, "停用的")
    await client.patch(f"/platform/model-profiles/{created['id']}", headers=headers, json={"enabled": False})
    response = await client.put(f"/platform/model-profiles/{created['id']}/default", headers=headers)
    assert response.status_code == 409
    assert response.json()["code"] == "model_profile_disabled"

    missing = await client.put(f"/platform/model-profiles/{MISSING_ID}/default", headers=headers)
    assert missing.status_code == 404


# ── PATCH：价格清空、provider、base_url、审计 ────────────────────────────


async def test_patch_null_clears_price_and_omitted_keeps_it(
    client: AsyncClient, mint_token: MintTokenFn
) -> None:
    headers = _auth(mint_token)
    created = await _create(client, headers, "带价格", inputPricePerMillion=2.0, outputPricePerMillion=6.0)
    url = f"/platform/model-profiles/{created['id']}"
    cleared = (await client.patch(url, headers=headers, json={"inputPricePerMillion": None})).json()
    assert cleared["inputPricePerMillion"] is None
    assert cleared["outputPricePerMillion"] == 6.0

    changed = (await client.patch(url, headers=headers, json={"provider": "anthropic-messages"})).json()
    assert changed["provider"] == "anthropic-messages"
    assert changed["outputPricePerMillion"] == 6.0


async def test_base_url_is_normalized_and_insecure_rejected(
    client: AsyncClient, mint_token: MintTokenFn
) -> None:
    headers = _auth(mint_token)
    created = await _create(client, headers, "地址")
    assert created["baseUrl"] == "https://dashscope.aliyuncs.com/compatible-mode/v1"
    bad = await client.patch(
        f"/platform/model-profiles/{created['id']}",
        headers=headers,
        json={"baseUrl": "http://example.com/v1"},
    )
    assert bad.status_code == 422
    assert bad.json()["code"] == "model_base_url_insecure"


async def test_create_update_delete_are_audited_without_secrets(
    client: AsyncClient, mint_token: MintTokenFn, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    headers = _auth(mint_token)
    created = await _create(client, headers, "审计")
    await client.patch(
        f"/platform/model-profiles/{created['id']}", headers=headers, json={"apiKey": "sk-new-key-123456"}
    )
    await client.delete(f"/platform/model-profiles/{created['id']}", headers=headers)
    # 顺序无关比较：Windows 时钟粒度粗，同一刻写下的几行 created_at 可能相同，按它排序不稳定。
    assert sorted(await _audit_actions(session_factory)) == [
        "model_profile.create",
        "model_profile.delete",
        "model_profile.update",
    ]
    async with session_factory() as session:
        details = str((await session.execute(select(AuditLog.detail))).scalars().all())
    assert "sk-new-key-123456" not in details
    assert KEY not in details


# ── 模板 / 发现 ─────────────────────────────────────────────────────────


class _FakeLister:
    def __init__(self) -> None:
        self.targets: list[ListingTarget] = []

    async def list_models(self, target: ListingTarget) -> ListingOutcome:
        self.targets.append(target)
        return ListingOutcome(attempted=True, models=(ListedModel(id="qwen-vl-max"),))


@pytest.fixture
def lister() -> Iterator[_FakeLister]:
    fake = _FakeLister()
    app.dependency_overrides[model_discovery] = lambda: fake
    yield fake
    app.dependency_overrides.pop(model_discovery, None)


async def test_presets_and_discover_with_form_key_never_echo_key(
    client: AsyncClient, mint_token: MintTokenFn, lister: _FakeLister
) -> None:
    headers = _auth(mint_token)
    presets = await client.get("/platform/models/presets", headers=headers)
    assert presets.status_code == 200
    assert "dashscope" in [item["id"] for item in presets.json()["items"]]

    response = await client.post(
        "/platform/models/discover",
        headers=headers,
        json={
            "presetId": "dashscope",
            "provider": "openai-chat-completions",
            "baseUrl": "https://dashscope.aliyuncs.com/compatible-mode/v1",
            "apiKey": KEY,
        },
    )
    assert response.status_code == 200
    assert response.json()["listed"] is True
    assert lister.targets[0].api_key == KEY
    _assert_no_secret(response.text)


async def test_discover_with_stored_profile_uses_stored_key(
    client: AsyncClient, mint_token: MintTokenFn, lister: _FakeLister
) -> None:
    headers = _auth(mint_token)
    created = await _create(client, headers, "已存")
    response = await client.post(
        "/platform/models/discover", headers=headers, json={"profileId": created["id"]}
    )
    assert response.status_code == 200
    assert lister.targets[0].api_key == KEY
    _assert_no_secret(response.text)


async def test_discover_rejects_mixed_or_empty_input(client: AsyncClient, mint_token: MintTokenFn) -> None:
    headers = _auth(mint_token)
    mixed = await client.post(
        "/platform/models/discover",
        headers=headers,
        json={"profileId": MISSING_ID, "baseUrl": "https://a.example.com"},
    )
    assert mixed.status_code == 422
    empty = await client.post("/platform/models/discover", headers=headers, json={})
    assert empty.status_code == 422
    insecure = await client.post(
        "/platform/models/discover",
        headers=headers,
        json={"provider": "openai-chat-completions", "baseUrl": "http://example.com/v1"},
    )
    assert insecure.status_code == 422
    assert insecure.json()["code"] == "model_base_url_insecure"


# ── 重算 ────────────────────────────────────────────────────────────────


async def _seed_usage(
    session_factory: async_sessionmaker[AsyncSession], profile_id: str, tenant_id: UUID, *, days_ago: int = 0
) -> None:
    async with session_factory() as session:
        for _ in range(2):
            session.add(
                UsageRecord(
                    tenant_id=tenant_id,
                    model_profile_id=UUID(profile_id),
                    scope=ModelProfileScope.PLATFORM,
                    purpose=UsagePurpose.PAGE_EXTRACTION,
                    provider="openai-chat-completions",
                    model="qwen-vl-max",
                    input_tokens=1_000_000,
                    output_tokens=500_000,
                    cost_cny=None,
                    created_at=now() - timedelta(days=days_ago),
                )
            )
        await session.commit()


async def _costs(session_factory: async_sessionmaker[AsyncSession]) -> list[float | None]:
    async with session_factory() as session:
        rows = (await session.execute(select(UsageRecord.cost_cny))).scalars().all()
    return [None if c is None else float(c) for c in rows]


async def test_reprice_dry_run_then_apply(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
) -> None:
    headers = _auth(mint_token)
    created = await _create(client, headers, "重算", inputPricePerMillion=2.0, outputPricePerMillion=4.0)
    await _seed_usage(session_factory, str(created["id"]), seeded_teacher.home_tenant.id)
    url = f"/platform/model-profiles/{created['id']}/reprice"

    dry = await client.post(url, headers=headers, json={})
    assert dry.status_code == 200
    # 每行 1M * 2 + 0.5M * 4 = 4；两行合计 8。
    assert dry.json() == {
        "rowCount": 2,
        "oldTotalCny": 0.0,
        "newTotalCny": 8.0,
        "applied": False,
        "abortedReason": None,
    }
    assert await _costs(session_factory) == [None, None]
    assert "model_profile.reprice" not in await _audit_actions(session_factory)

    applied = await client.post(url, headers=headers, json={"apply": True})
    assert applied.json()["applied"] is True
    assert applied.json()["newTotalCny"] == 8.0
    assert await _costs(session_factory) == [4.0, 4.0]
    assert "model_profile.reprice" in await _audit_actions(session_factory)


async def test_reprice_unpriced_profile_yields_zero_total_and_null_costs(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
) -> None:
    headers = _auth(mint_token)
    created = await _create(client, headers, "未定价")
    await _seed_usage(session_factory, str(created["id"]), seeded_teacher.home_tenant.id)
    result = await client.post(
        f"/platform/model-profiles/{created['id']}/reprice", headers=headers, json={"apply": True}
    )
    assert result.json()["newTotalCny"] == 0.0
    assert await _costs(session_factory) == [None, None]


async def test_reprice_window_max_rows_guard_and_validation(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
) -> None:
    headers = _auth(mint_token)
    created = await _create(client, headers, "窗口", inputPricePerMillion=2.0)
    await _seed_usage(session_factory, str(created["id"]), seeded_teacher.home_tenant.id, days_ago=30)
    url = f"/platform/model-profiles/{created['id']}/reprice"

    outside = await client.post(url, headers=headers, json={"from": now().date().isoformat()})
    assert outside.json()["rowCount"] == 0

    guarded = (await client.post(url, headers=headers, json={"apply": True, "maxRows": 1})).json()
    assert guarded["rowCount"] == 2
    assert guarded["applied"] is False
    assert guarded["abortedReason"]
    assert guarded["newTotalCny"] is None
    assert await _costs(session_factory) == [None, None]

    bad_date = await client.post(url, headers=headers, json={"from": "not-a-date"})
    assert bad_date.status_code == 422
    unknown = await client.post(f"/platform/model-profiles/{MISSING_ID}/reprice", headers=headers, json={})
    assert unknown.status_code == 404


async def test_profile_responses_never_contain_secret_material(
    client: AsyncClient, mint_token: MintTokenFn
) -> None:
    headers = _auth(mint_token)
    created = await _create(client, headers, "脱敏")
    listing = await client.get("/platform/model-profiles", headers=headers)
    patched = await client.patch(
        f"/platform/model-profiles/{created['id']}", headers=headers, json={"displayName": "脱敏2"}
    )
    for text in (str(created), listing.text, patched.text):
        _assert_no_secret(text)
    assert "••" in str(created["apiKeyMask"])
