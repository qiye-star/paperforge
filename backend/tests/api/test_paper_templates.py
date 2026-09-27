"""``POST /paper-templates`` / ``PUT /paper-templates/{id}`` / ``GET /paper-templates`` /

``DELETE /paper-templates/{id}``（docs/plan/12 Task 4，D4/R22）：我的模板——教师自建的组卷
模板（预设 + 板块结构 + 分值规则）。四个内置预设是前端冻结数据，从不落库，这里只测教师
自建（``kind = custom``）行的端点接线：鉴权、校验、重名 409、按学科/学段过滤、按
``updatedAt`` 降序、跨租户 404。
"""

from __future__ import annotations

from datetime import timedelta
from typing import Any
from uuid import UUID, uuid4

from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import PaperTemplateKind
from jianti_adapters.db.models.papers import PaperTemplate
from jianti_core.time import now
from tests.api.conftest import MintTokenFn, SeededTeacher

SessionFactory = async_sessionmaker[AsyncSession]


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def _section(**overrides: Any) -> dict[str, Any]:
    section: dict[str, Any] = {
        "id": "objective",
        "title": "客观题",
        "acceptedTypes": ["single"],
        "defaultScore": 5,
        "scoreSequence": [],
    }
    section.update(overrides)
    return section


def _adjustables(**overrides: Any) -> dict[str, Any]:
    adjustables: dict[str, Any] = {
        "columns": 1,
        "showCandidateInfo": True,
        "notice": "请携带计算器",
        "sections": [_section()],
    }
    adjustables.update(overrides)
    return adjustables


def _payload(**overrides: Any) -> dict[str, Any]:
    body: dict[str, Any] = {
        "name": "期中模板",
        "subject": "数学",
        "stage": "middle",
        "presetKey": "classroom_quiz",
        "adjustables": _adjustables(),
    }
    body.update(overrides)
    return body


async def _create(client: AsyncClient, token: str, **overrides: Any) -> Any:
    return await client.post("/paper-templates", headers=_auth(token), json=_payload(**overrides))


async def _template_row(session_factory: SessionFactory, template_id: str) -> PaperTemplate | None:
    async with session_factory() as session:
        return (
            await session.execute(select(PaperTemplate).where(PaperTemplate.id == UUID(template_id)))
        ).scalar_one_or_none()


async def _seed_foreign_template(session_factory: SessionFactory, tenant_id: UUID, *, name: str) -> UUID:
    async with session_factory() as session:
        foreign = PaperTemplate(
            tenant_id=tenant_id,
            name=name,
            subject="数学",
            stage="middle",
            kind=PaperTemplateKind.CUSTOM,
            description="",
            preset_key="classroom_quiz",
            adjustables=_adjustables(),
        )
        session.add(foreign)
        await session.commit()
        return foreign.id


# ── POST /paper-templates ────────────────────────────────────────────────────


async def test_create_returns_201_with_kind_custom_and_original_fields(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    response = await _create(client, mint_token())

    assert response.status_code == 201, response.text
    body = response.json()
    assert body["name"] == "期中模板"
    assert body["presetKey"] == "classroom_quiz"
    assert body["adjustables"]["sections"] == [_section()]
    assert "id" in body and "createdAt" in body and "updatedAt" in body


async def test_create_persists_kind_custom_preset_key_and_adjustables_verbatim(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    created = (await _create(client, mint_token())).json()

    row = await _template_row(session_factory, created["id"])
    assert row is not None
    assert row.kind == PaperTemplateKind.CUSTOM
    assert row.preset_key == "classroom_quiz"
    assert row.adjustables["sections"] == [_section()]
    assert row.description == ""


async def test_create_duplicate_name_after_trim_is_409(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    first = await _create(client, token, name="重复模板")
    assert first.status_code == 201, first.text

    response = await _create(client, token, name="  重复模板  ")

    assert response.status_code == 409, response.text
    assert response.json()["code"] == "duplicate_name"


async def test_create_empty_sections_is_422(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    response = await _create(client, mint_token(), adjustables=_adjustables(sections=[]))
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"


async def test_create_thirteen_sections_is_422(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    sections = [_section(id=f"s{i}", title=f"板块{i}") for i in range(13)]
    response = await _create(client, mint_token(), adjustables=_adjustables(sections=sections))
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"


async def test_create_name_61_chars_is_422(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    response = await _create(client, mint_token(), name="模" * 61)
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"


async def test_create_requires_auth(client: AsyncClient) -> None:
    response = await client.post("/paper-templates", json=_payload())
    assert response.status_code == 401


# ── PUT /paper-templates/{id} ────────────────────────────────────────────────


async def test_put_same_id_overwrites_successfully(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    created = (await _create(client, token)).json()

    response = await client.put(
        f"/paper-templates/{created['id']}",
        headers=_auth(token),
        json=_payload(
            subject="物理",
            adjustables=_adjustables(
                columns=2,
                showCandidateInfo=False,
                notice="改过的注意事项",
                sections=[_section(title="选择题")],
            ),
        ),
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["id"] == created["id"]
    assert body["subject"] == "物理"
    assert body["adjustables"]["columns"] == 2
    assert body["adjustables"]["sections"][0]["title"] == "选择题"


async def test_put_to_another_existing_name_is_409(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    await _create(client, token, name="已占用")
    mine = (await _create(client, token, name="待改名")).json()

    response = await client.put(
        f"/paper-templates/{mine['id']}", headers=_auth(token), json=_payload(name="已占用")
    )

    assert response.status_code == 409, response.text
    assert response.json()["code"] == "duplicate_name"


async def test_put_missing_template_is_404(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    response = await client.put(
        f"/paper-templates/{uuid4()}", headers=_auth(mint_token()), json=_payload()
    )
    assert response.status_code == 404, response.text


async def test_put_cross_tenant_template_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    foreign_id = await _seed_foreign_template(
        session_factory, seeded_teacher.other_tenant.id, name="他校模板"
    )

    response = await client.put(
        f"/paper-templates/{foreign_id}", headers=_auth(mint_token()), json=_payload()
    )
    assert response.status_code == 404, response.text


async def test_put_requires_auth(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    created = (await _create(client, mint_token())).json()
    response = await client.put(f"/paper-templates/{created['id']}", json=_payload())
    assert response.status_code == 401


# ── GET /paper-templates ─────────────────────────────────────────────────────


async def test_list_filters_by_subject_and_stage_and_orders_by_updated_at_desc(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    token = mint_token()
    older = (await _create(client, token, name="数学初中甲", subject="数学", stage="middle")).json()
    newer = (await _create(client, token, name="数学初中乙", subject="数学", stage="middle")).json()
    await _create(client, token, name="数学高中", subject="数学", stage="high")
    await _create(client, token, name="语文初中", subject="语文", stage="middle")

    # 显式钉住时间戳，避免同一微秒内写入导致 updated_at 打平（内存 SQLite 单进程写入极快）。
    base = now()
    async with session_factory() as session:
        older_row = await session.get(PaperTemplate, UUID(older["id"]))
        newer_row = await session.get(PaperTemplate, UUID(newer["id"]))
        assert older_row is not None and newer_row is not None
        older_row.updated_at = base
        newer_row.updated_at = base + timedelta(minutes=1)
        await session.commit()

    response = await client.get(
        "/paper-templates", headers=_auth(token), params={"subject": "数学", "stage": "middle"}
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert [item["id"] for item in body] == [newer["id"], older["id"]]


async def test_list_requires_auth(client: AsyncClient) -> None:
    response = await client.get("/paper-templates")
    assert response.status_code == 401


# ── DELETE /paper-templates/{id} ─────────────────────────────────────────────


async def test_delete_returns_204_and_removes_row(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    token = mint_token()
    created = (await _create(client, token)).json()

    response = await client.delete(f"/paper-templates/{created['id']}", headers=_auth(token))

    assert response.status_code == 204, response.text
    assert await _template_row(session_factory, created["id"]) is None


async def test_delete_missing_template_is_404(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    response = await client.delete(f"/paper-templates/{uuid4()}", headers=_auth(mint_token()))
    assert response.status_code == 404, response.text


async def test_delete_cross_tenant_template_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    foreign_id = await _seed_foreign_template(
        session_factory, seeded_teacher.other_tenant.id, name="他校模板2"
    )

    response = await client.delete(f"/paper-templates/{foreign_id}", headers=_auth(mint_token()))
    assert response.status_code == 404, response.text


async def test_delete_requires_auth(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    created = (await _create(client, mint_token())).json()
    response = await client.delete(f"/paper-templates/{created['id']}")
    assert response.status_code == 401
