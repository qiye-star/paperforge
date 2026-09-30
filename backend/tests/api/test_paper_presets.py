"""阶段 14 D3：组卷预设版本化。

- ``GET /paper-presets``：租户成员读已发布 + 已停用版本，草稿不外泄，业务池之外的令牌一律 404/401；
- ``/platform/paper-presets*``：运营新建草稿（严格形状）、编辑草稿、发布、停用、审计；
- 试卷 ``settings.presetVersion``：新建 = 该键最大已发布版本，保存沿用已记录版本，旧试卷缺该字段读作 1。
"""

from __future__ import annotations

import copy
import json
from importlib import resources
from typing import Any
from uuid import UUID

import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import DocumentStatus, PaperPresetVersionStatus
from jianti_adapters.db.models.identity import AuditLog
from jianti_adapters.db.models.ingestion import Document
from jianti_adapters.db.models.papers import Paper, PaperPresetVersion
from jianti_core.types import PLATFORM_TENANT_ID
from tests.api.conftest import OPS_AUD, OPS_ORG, MintTokenFn, SeededQuestions, SeededTeacher

SessionFactory = async_sessionmaker[AsyncSession]


def _v1() -> dict[str, dict[str, Any]]:
    text = resources.files("jianti_domains.papers").joinpath("preset_v1.json").read_text(encoding="utf-8")
    return {
        item["key"]: {name: value for name, value in item.items() if name != "key"}
        for item in json.loads(text)["presets"]
    }


def _ops(mint_token: MintTokenFn) -> dict[str, str]:
    token = mint_token(sub="u-ops-presets", organization=OPS_ORG, audience=OPS_AUD)
    return {"Authorization": f"Bearer {token}"}


def _biz(mint_token: MintTokenFn) -> dict[str, str]:
    return {"Authorization": f"Bearer {mint_token()}"}


@pytest_asyncio.fixture(loop_scope="session", autouse=True)
async def _teacher(seeded_teacher: SeededTeacher) -> SeededTeacher:
    return seeded_teacher


@pytest_asyncio.fixture(loop_scope="session", autouse=True)
async def _clean_presets(session_factory: SessionFactory) -> None:
    async with session_factory() as session:
        for row in (await session.execute(select(PaperPresetVersion))).scalars().all():
            await session.delete(row)
        await session.commit()


async def _seed_v1(session_factory: SessionFactory, keys: tuple[str, ...] = ("zhongkao_math",)) -> None:
    v1 = _v1()
    async with session_factory() as session:
        for key in keys:
            session.add(
                PaperPresetVersion(
                    tenant_id=PLATFORM_TENANT_ID,
                    key=key,
                    version=1,
                    definition=v1[key],
                    status=PaperPresetVersionStatus.PUBLISHED,
                )
            )
        await session.commit()


def _definition(**overrides: Any) -> dict[str, Any]:
    definition = copy.deepcopy(_v1()["zhongkao_math"])
    definition["name"] = "中考数学 v2"
    definition.update(overrides)
    return definition


async def _create_version(
    client: AsyncClient, mint_token: MintTokenFn, key: str = "zhongkao_math", **overrides: Any
) -> dict[str, Any]:
    response = await client.post(
        f"/platform/paper-presets/{key}/versions",
        json={"definition": _definition(**overrides), "note": "调整页边距"},
        headers=_ops(mint_token),
    )
    assert response.status_code == 201, response.text
    return dict(response.json())


async def _publish(
    client: AsyncClient, mint_token: MintTokenFn, version: int, key: str = "zhongkao_math"
) -> Any:
    return await client.post(
        f"/platform/paper-presets/{key}/versions/{version}/publish", headers=_ops(mint_token)
    )


# ── 运营端 ────────────────────────────────────────────────────────────────


async def test_create_draft_numbers_versions_and_records_note(
    client: AsyncClient, session_factory: SessionFactory, mint_token: MintTokenFn
) -> None:
    await _seed_v1(session_factory)
    first = await _create_version(client, mint_token)
    second = await _create_version(client, mint_token)
    assert (first["version"], second["version"]) == (2, 3)
    assert first["status"] == "draft"
    assert first["note"] == "调整页边距"
    assert first["definition"]["name"] == "中考数学 v2"
    assert first["definition"]["style"]["marginLeft"] == 22


async def test_create_draft_when_key_has_no_rows_starts_at_1(
    client: AsyncClient, mint_token: MintTokenFn
) -> None:
    assert (await _create_version(client, mint_token, key="gaokao_math"))["version"] == 1


async def test_definition_shape_is_strict(client: AsyncClient, mint_token: MintTokenFn) -> None:
    url = "/platform/paper-presets/zhongkao_math/versions"
    headers = _ops(mint_token)

    unknown_top = _definition(extra=1)
    unknown_style = _definition()
    unknown_style["style"]["fancy"] = True
    missing_style = _definition()
    del missing_style["style"]["marginTop"]
    snake_case = _definition()
    snake_case["style"]["margin_top"] = snake_case["style"].pop("marginTop")
    bad_enum = _definition()
    bad_enum["style"]["headerStyle"] = "wild"
    bad_type = _definition()
    bad_type["style"]["bodySize"] = "10.5"
    bool_as_number = _definition()
    bool_as_number["style"]["bodySize"] = True
    bad_section = _definition()
    bad_section["sections"][0]["acceptedTypes"] = ["nonsense"]
    no_sections = _definition(sections=[])

    for bad in (
        unknown_top,
        unknown_style,
        missing_style,
        snake_case,
        bad_enum,
        bad_type,
        bool_as_number,
        bad_section,
        no_sections,
    ):
        response = await client.post(url, json={"definition": bad}, headers=headers)
        assert response.status_code == 422, response.text
        assert response.json()["code"] == "validation_failed"
    no_definition = await client.post(url, json={}, headers=headers)
    assert no_definition.status_code == 422


async def test_unknown_key_is_404(client: AsyncClient, mint_token: MintTokenFn) -> None:
    response = await client.post(
        "/platform/paper-presets/nope/versions", json={"definition": _definition()}, headers=_ops(mint_token)
    )
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_patch_draft_only(
    client: AsyncClient, session_factory: SessionFactory, mint_token: MintTokenFn
) -> None:
    await _seed_v1(session_factory)
    draft = await _create_version(client, mint_token)
    url = f"/platform/paper-presets/zhongkao_math/versions/{draft['version']}"
    headers = _ops(mint_token)

    edited = await client.patch(url, json={"definition": _definition(name="改名")}, headers=headers)
    assert edited.status_code == 200, edited.text
    assert edited.json()["definition"]["name"] == "改名"
    assert edited.json()["note"] == "调整页边距"  # note 缺省 = 不动

    cleared = await client.patch(url, json={"note": None}, headers=headers)
    assert cleared.json()["note"] is None

    assert (await client.patch(url, json={}, headers=headers)).status_code == 422
    assert (await client.patch(url, json={"definition": None}, headers=headers)).status_code == 422
    bad = _definition()
    bad["style"]["nope"] = 1
    assert (await client.patch(url, json={"definition": bad}, headers=headers)).status_code == 422

    await _publish(client, mint_token, draft["version"])
    locked = await client.patch(url, json={"note": "x"}, headers=headers)
    assert locked.status_code == 409
    assert locked.json()["code"] == "preset_version_not_draft"

    missing = await client.patch(
        "/platform/paper-presets/zhongkao_math/versions/99", json={"note": "x"}, headers=headers
    )
    assert missing.status_code == 404


async def test_publish_and_retire_rules_and_audit(
    client: AsyncClient, session_factory: SessionFactory, mint_token: MintTokenFn
) -> None:
    await _seed_v1(session_factory)
    draft = await _create_version(client, mint_token)
    headers = _ops(mint_token)

    # 草稿不能停用
    early = await client.post("/platform/paper-presets/zhongkao_math/versions/2/retire", headers=headers)
    assert early.status_code == 409
    assert early.json()["code"] == "preset_version_not_published"

    published = await _publish(client, mint_token, draft["version"])
    assert published.status_code == 200, published.text
    assert published.json()["status"] == "published"
    again = await _publish(client, mint_token, draft["version"])
    assert again.status_code == 409
    assert again.json()["code"] == "preset_version_not_draft"

    retired = await client.post("/platform/paper-presets/zhongkao_math/versions/1/retire", headers=headers)
    assert retired.status_code == 200, retired.text
    assert retired.json()["status"] == "retired"

    # 唯一的已发布版本不能停用
    last = await client.post("/platform/paper-presets/zhongkao_math/versions/2/retire", headers=headers)
    assert last.status_code == 409
    assert last.json()["code"] == "preset_last_published"

    async with session_factory() as session:
        rows = (
            (await session.execute(select(AuditLog).where(AuditLog.target_type == "paper_preset_version")))
            .scalars()
            .all()
        )
    assert sorted(row.action for row in rows) == ["preset.publish", "preset.retire"]
    assert all(row.tenant_id == PLATFORM_TENANT_ID and row.actor_pool == "ops" for row in rows)
    assert all(row.detail["key"] == "zhongkao_math" for row in rows)


async def test_platform_list_includes_drafts_and_retired(
    client: AsyncClient, session_factory: SessionFactory, mint_token: MintTokenFn
) -> None:
    await _seed_v1(session_factory, ("gaokao_math", "zhongkao_math"))
    await _create_version(client, mint_token)
    response = await client.get("/platform/paper-presets", headers=_ops(mint_token))
    assert response.status_code == 200
    assert [(row["key"], row["version"], row["status"]) for row in response.json()] == [
        ("gaokao_math", 1, "published"),
        ("zhongkao_math", 1, "published"),
        ("zhongkao_math", 2, "draft"),
    ]


async def test_business_token_gets_404_on_platform_endpoints(
    client: AsyncClient, mint_token: MintTokenFn
) -> None:
    headers = _biz(mint_token)
    for method, path in (
        ("GET", "/platform/paper-presets"),
        ("POST", "/platform/paper-presets/zhongkao_math/versions"),
        ("PATCH", "/platform/paper-presets/zhongkao_math/versions/1"),
        ("POST", "/platform/paper-presets/zhongkao_math/versions/1/publish"),
        ("POST", "/platform/paper-presets/zhongkao_math/versions/1/retire"),
    ):
        body = {} if method in ("POST", "PATCH") else None
        response = await client.request(method, path, headers=headers, json=body)
        assert response.status_code == 404, f"{method} {path}: {response.status_code}"
        assert response.json()["code"] == "not_found"


# ── 教师端读取 ────────────────────────────────────────────────────────────


async def test_tenant_list_returns_published_and_retired_never_drafts(
    client: AsyncClient, session_factory: SessionFactory, mint_token: MintTokenFn
) -> None:
    await _seed_v1(session_factory)
    await _create_version(client, mint_token)  # v2 草稿
    await _create_version(client, mint_token)  # v3
    await _publish(client, mint_token, 3)
    await client.post("/platform/paper-presets/zhongkao_math/versions/1/retire", headers=_ops(mint_token))

    response = await client.get("/paper-presets", headers=_biz(mint_token))
    assert response.status_code == 200, response.text
    presets = response.json()["presets"]
    assert [(p["key"], p["version"], p["status"]) for p in presets] == [
        ("zhongkao_math", 1, "retired"),
        ("zhongkao_math", 3, "published"),
    ]
    assert presets[0]["definition"] == _v1()["zhongkao_math"]


async def test_tenant_list_requires_login_and_rejects_ops_token(
    client: AsyncClient, mint_token: MintTokenFn
) -> None:
    assert (await client.get("/paper-presets")).status_code == 401
    # 运营池令牌走不通业务链（签发者不同）。
    assert (await client.get("/paper-presets", headers=_ops(mint_token))).status_code == 401


# ── 试卷记录版本 ──────────────────────────────────────────────────────────


def _settings(**overrides: Any) -> dict[str, Any]:
    settings: dict[str, Any] = {
        "version": 1,
        "presetKey": "zhongkao_math",
        "subject": "数学",
        "stage": "middle",
        "columns": 1,
        "showCandidateInfo": True,
        "notice": "",
        "sections": [
            {
                "id": "choice",
                "title": "选择题",
                "acceptedTypes": ["single", "multiple"],
                "defaultScore": 4,
                "scoreSequence": [],
            }
        ],
    }
    settings.update(overrides)
    return settings


@pytest_asyncio.fixture(loop_scope="session")
async def bank(session_factory: SessionFactory, seeded_questions: SeededQuestions) -> SeededQuestions:
    async with session_factory() as session:
        await session.execute(
            update(Document)
            .where(Document.id.in_([seeded_questions.document.id, seeded_questions.other_document.id]))
            .values(status=DocumentStatus.COMPLETE)
        )
        await session.commit()
    return seeded_questions


def _body(bank: SeededQuestions, settings: dict[str, Any]) -> dict[str, Any]:
    question = bank.questions[0]
    return {
        "title": "卷",
        "subtitle": "",
        "settings": settings,
        "items": [{"questionId": str(question.id), "sectionId": "choice", "score": 4}],
    }


async def _new_paper(
    client: AsyncClient, mint_token: MintTokenFn, bank: SeededQuestions, **overrides: Any
) -> dict[str, Any]:
    response = await client.post(
        "/papers", json=_body(bank, _settings(**overrides)), headers=_biz(mint_token)
    )
    assert response.status_code == 201, response.text
    return dict(response.json())


async def test_new_paper_records_latest_published_version(
    client: AsyncClient, session_factory: SessionFactory, mint_token: MintTokenFn, bank: SeededQuestions
) -> None:
    await _seed_v1(session_factory)
    first = await _new_paper(client, mint_token, bank)
    assert first["settings"]["presetVersion"] == 1

    await _create_version(client, mint_token)
    await _publish(client, mint_token, 2)
    second = await _new_paper(client, mint_token, bank)
    assert second["settings"]["presetVersion"] == 2
    # 旧卷不变
    reread = await client.get(f"/papers/{first['id']}", headers=_biz(mint_token))
    assert reread.json()["settings"]["presetVersion"] == 1


async def test_new_paper_without_seeded_presets_defaults_to_v1(
    client: AsyncClient, mint_token: MintTokenFn, bank: SeededQuestions
) -> None:
    assert (await _new_paper(client, mint_token, bank))["settings"]["presetVersion"] == 1


async def test_save_keeps_recorded_version_and_new_key_takes_latest(
    client: AsyncClient, session_factory: SessionFactory, mint_token: MintTokenFn, bank: SeededQuestions
) -> None:
    await _seed_v1(session_factory, ("zhongkao_math", "gaokao_math"))
    paper = await _new_paper(client, mint_token, bank)
    await _create_version(client, mint_token)
    await _publish(client, mint_token, 2)
    headers = _biz(mint_token)

    # 客户端不带版本：沿用 1（不因 v2 发布而漂移）
    saved = await client.put(f"/papers/{paper['id']}", json=_body(bank, _settings()), headers=headers)
    assert saved.status_code == 200, saved.text
    assert saved.json()["settings"]["presetVersion"] == 1

    # 客户端显式带 1（已记录版本）也可以；带 2 = 显式切到新版
    explicit = await client.put(
        f"/papers/{paper['id']}", json=_body(bank, _settings(presetVersion=2)), headers=headers
    )
    assert explicit.json()["settings"]["presetVersion"] == 2

    # 换了预设：该键最大已发布版本（gaokao 只有 v1）
    switched = await client.put(
        f"/papers/{paper['id']}", json=_body(bank, _settings(presetKey="gaokao_math")), headers=headers
    )
    assert switched.json()["settings"] == {**switched.json()["settings"], "presetKey": "gaokao_math"}
    assert switched.json()["settings"]["presetVersion"] == 1


async def test_unavailable_version_is_422(
    client: AsyncClient, session_factory: SessionFactory, mint_token: MintTokenFn, bank: SeededQuestions
) -> None:
    await _seed_v1(session_factory)
    await _create_version(client, mint_token)  # v2 仍是草稿
    headers = _biz(mint_token)
    for version in (2, 99):
        response = await client.post(
            "/papers", json=_body(bank, _settings(presetVersion=version)), headers=headers
        )
        assert response.status_code == 422, response.text
        assert response.json()["extra"]["reason"] == "preset_version_unavailable"
    zero = await client.post("/papers", json=_body(bank, _settings(presetVersion=0)), headers=headers)
    assert zero.status_code == 422


async def test_old_paper_without_version_reads_as_v1(
    client: AsyncClient, session_factory: SessionFactory, mint_token: MintTokenFn, bank: SeededQuestions
) -> None:
    paper = await _new_paper(client, mint_token, bank)
    async with session_factory() as session:
        row = await session.get(Paper, UUID(paper["id"]))
        assert row is not None
        stored = dict(row.settings)
        del stored["presetVersion"]
        row.settings = stored
        await session.commit()

    reread = await client.get(f"/papers/{paper['id']}", headers=_biz(mint_token))
    assert reread.status_code == 200
    assert reread.json()["settings"]["presetVersion"] == 1

    # 之后即使发布了 v2，未带版本的旧卷保存后仍是 1
    await _seed_v1(session_factory)
    await _create_version(client, mint_token)
    await _publish(client, mint_token, 2)
    saved = await client.put(
        f"/papers/{paper['id']}", json=_body(bank, _settings()), headers=_biz(mint_token)
    )
    assert saved.json()["settings"]["presetVersion"] == 1
