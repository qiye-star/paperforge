"""试卷读写（docs/plan/12 Task 2）：``POST /papers``、``GET/PUT/PATCH/DELETE /papers/{id}``、

``POST /papers/{id}/copy``。规则（条目数量、去重、板块、分值、材料连续）在
``jianti_domains.papers.items``，设置的宽容读取在 ``jianti_domains.papers.settings``——这里测端点接线：
Pydantic 422 的字段定位、R8 的可用性（新增条目必须是卡片、已保存的条目原样保留）、跨租户 404、
PATCH 的「缺省 / 显式 null」、复制与删除（R10 已布置拒删、R23 复制）。

外键级联 / RESTRICT 只在真实 PostgreSQL 上生效，见 ``tests/integration/test_paper_restrict.py``。
"""

from __future__ import annotations

from decimal import Decimal
from typing import Any
from uuid import UUID, uuid4

import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import DocumentStatus, QuestionStatus
from jianti_adapters.db.models.bank import Question, QuestionMaterial, QuestionMergeGroup
from jianti_adapters.db.models.ingestion import Document
from jianti_adapters.db.models.papers import Paper, PaperFolder, PaperItem
from jianti_adapters.db.models.teaching import Assignment
from tests.api.conftest import MintTokenFn, SeededQuestions, SeededTeacher

SessionFactory = async_sessionmaker[AsyncSession]


def _auth(mint_token: MintTokenFn) -> dict[str, str]:
    return {"Authorization": f"Bearer {mint_token()}"}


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
            },
            {
                "id": "answer",
                "title": "解答题",
                "acceptedTypes": ["answer"],
                "defaultScore": 10,
                "scoreSequence": [],
            },
        ],
    }
    settings.update(overrides)
    return settings


def _item(question: Question, *, section_id: str = "choice", score: float = 4) -> dict[str, Any]:
    return {"questionId": str(question.id), "sectionId": section_id, "score": score}


def _body(items: list[dict[str, Any]], **overrides: Any) -> dict[str, Any]:
    body: dict[str, Any] = {
        "title": "初中数学练习卷",
        "subtitle": "建议用时 90 分钟",
        "settings": _settings(),
        "items": items,
    }
    body.update(overrides)
    return body


@pytest_asyncio.fixture(loop_scope="session")
async def bank(session_factory: SessionFactory, seeded_questions: SeededQuestions) -> SeededQuestions:
    """``seeded_questions`` 的三道题放进题库：文档 ``complete``（题目本来就是 ``approved``）。"""
    async with session_factory() as session:
        await session.execute(
            update(Document)
            .where(Document.id.in_([seeded_questions.document.id, seeded_questions.other_document.id]))
            .values(status=DocumentStatus.COMPLETE)
        )
        await session.commit()
    return seeded_questions


async def _create(client: AsyncClient, mint_token: MintTokenFn, body: dict[str, Any]) -> dict[str, Any]:
    response = await client.post("/papers", json=body, headers=_auth(mint_token))
    assert response.status_code == 201, response.text
    return dict(response.json())


async def _set_status(session_factory: SessionFactory, question: Question, status: QuestionStatus) -> None:
    async with session_factory() as session:
        await session.execute(update(Question).where(Question.id == question.id).values(status=status))
        await session.commit()


# ── 新建 / 读取 ───────────────────────────────────────────────────────────────


async def test_create_then_get_roundtrip(
    client: AsyncClient, bank: SeededQuestions, mint_token: MintTokenFn
) -> None:
    q1, q2, _ = bank.questions
    body = {
        "title": "初中数学练习卷",
        "subtitle": "建议用时 90 分钟",
        "settings": {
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
        },
        "items": [
            {"questionId": str(q2.id), "sectionId": "choice", "score": 4},
            {"questionId": str(q1.id), "sectionId": "choice", "score": 2.5},
        ],
    }
    created = await client.post("/papers", json=body, headers=_auth(mint_token))
    assert created.status_code == 201, created.text
    paper = created.json()
    assert [i["questionId"] for i in paper["items"]] == [str(q2.id), str(q1.id)]  # 顺序 = 请求顺序
    assert paper["totalScore"] == 6.5
    assert paper["folderId"] is None
    assert paper["settings"] == {**body["settings"], "presetVersion": 1}  # 阶段 14 D3：服务端补记版本

    got = await client.get(f"/papers/{paper['id']}", headers=_auth(mint_token))
    assert got.status_code == 200, got.text
    assert got.json()["items"][1]["score"] == 2.5 and got.json()["items"][0]["inBank"] is True
    assert got.json()["items"][0]["question"]["id"] == str(q2.id)
    assert got.json()["items"][0]["question"]["stem"] == q2.stem


async def test_create_into_folder(
    client: AsyncClient,
    bank: SeededQuestions,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    async with session_factory() as session:
        folder = PaperFolder(tenant_id=seeded_teacher.home_tenant.id, parent_id=None, name="期中")
        session.add(folder)
        await session.commit()
    paper = await _create(
        client, mint_token, {**_body([_item(bank.questions[0])]), "folderId": str(folder.id)}
    )
    assert paper["folderId"] == str(folder.id)


async def test_create_into_foreign_folder_is_404(
    client: AsyncClient,
    bank: SeededQuestions,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    async with session_factory() as session:
        foreign = PaperFolder(tenant_id=seeded_teacher.other_tenant.id, parent_id=None, name="他校")
        session.add(foreign)
        await session.commit()
    response = await client.post(
        "/papers",
        json={**_body([_item(bank.questions[0])]), "folderId": str(foreign.id)},
        headers=_auth(mint_token),
    )
    assert response.status_code == 404, response.text


# ── 保存（整体替换）──────────────────────────────────────────────────────────


async def test_put_replaces_items_and_bumps_updated_at(
    client: AsyncClient, bank: SeededQuestions, mint_token: MintTokenFn
) -> None:
    q1, q2, q3 = bank.questions
    paper = await _create(client, mint_token, _body([_item(q1), _item(q2), _item(q3)]))

    body = _body([_item(q3, score=5), _item(q1, score=0.5)], title="改过的卷", subtitle="")
    saved = await client.put(f"/papers/{paper['id']}", json=body, headers=_auth(mint_token))
    assert saved.status_code == 200, saved.text

    got = (await client.get(f"/papers/{paper['id']}", headers=_auth(mint_token))).json()
    assert [(i["questionId"], i["score"]) for i in got["items"]] == [(str(q3.id), 5), (str(q1.id), 0.5)]
    assert got["title"] == "改过的卷"
    assert got["subtitle"] == ""
    assert got["totalScore"] == 5.5
    assert got["updatedAt"] > paper["updatedAt"]
    assert saved.json() == got


async def test_put_can_move_item_to_another_section(
    client: AsyncClient, bank: SeededQuestions, mint_token: MintTokenFn
) -> None:
    q1, q2, _ = bank.questions
    paper = await _create(client, mint_token, _body([_item(q1), _item(q2)]))
    body = _body([_item(q1), _item(q2, section_id="answer", score=12)])
    saved = await client.put(f"/papers/{paper['id']}", json=body, headers=_auth(mint_token))
    assert saved.status_code == 200, saved.text
    assert [i["sectionId"] for i in saved.json()["items"]] == ["choice", "answer"]


# ── Pydantic 422 ──────────────────────────────────────────────────────────────


async def test_empty_items_is_422(
    client: AsyncClient, bank: SeededQuestions, mint_token: MintTokenFn
) -> None:
    response = await client.post("/papers", json=_body([]), headers=_auth(mint_token))
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"


async def test_duplicate_question_is_422(
    client: AsyncClient, bank: SeededQuestions, mint_token: MintTokenFn
) -> None:
    q1 = bank.questions[0]
    response = await client.post("/papers", json=_body([_item(q1), _item(q1)]), headers=_auth(mint_token))
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"


async def test_unknown_section_is_422(
    client: AsyncClient, bank: SeededQuestions, mint_token: MintTokenFn
) -> None:
    response = await client.post(
        "/papers", json=_body([_item(bank.questions[0], section_id="nope")]), headers=_auth(mint_token)
    )
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"


async def test_invalid_scores_are_422(
    client: AsyncClient, bank: SeededQuestions, mint_token: MintTokenFn
) -> None:
    for score in (100.5, -1, 2.3):
        response = await client.post(
            "/papers", json=_body([_item(bank.questions[0], score=score)]), headers=_auth(mint_token)
        )
        assert response.status_code == 422, (score, response.text)
        assert response.json()["code"] == "validation_failed"


async def test_nan_and_infinite_scores_are_422(
    client: AsyncClient, bank: SeededQuestions, mint_token: MintTokenFn
) -> None:
    """Python 的 ``json`` 接受 ``NaN``/``Infinity`` 字面量；``Decimal("NaN")`` 进领域层的 ``check_score``

    会抛 ``InvalidOperation``（500）——Pydantic 这一层必须先拒掉。条目分值与板块默认分都要拦。
    """
    question_id = str(bank.questions[0].id)
    for literal in ("NaN", "Infinity", "-Infinity"):
        raw = (
            '{"title": "卷", "subtitle": "", "settings": '
            + _json(_settings())
            + ', "items": [{"questionId": "'
            + question_id
            + '", "sectionId": "choice", "score": '
            + literal
            + "}]}"
        )
        response = await client.post(
            "/papers", content=raw, headers={**_auth(mint_token), "Content-Type": "application/json"}
        )
        assert response.status_code == 422, (literal, response.text)
        assert response.json()["code"] == "validation_failed"

        section_raw = _json(_settings()).replace('"defaultScore": 4', f'"defaultScore": {literal}')
        raw = (
            '{"title": "卷", "subtitle": "", "settings": '
            + section_raw
            + ', "items": [{"questionId": "'
            + question_id
            + '", "sectionId": "choice", "score": 4}]}'
        )
        response = await client.post(
            "/papers", content=raw, headers={**_auth(mint_token), "Content-Type": "application/json"}
        )
        assert response.status_code == 422, (literal, response.text)


def _json(value: Any) -> str:
    import json

    return json.dumps(value, ensure_ascii=False)


async def test_unknown_preset_is_422(
    client: AsyncClient, bank: SeededQuestions, mint_token: MintTokenFn
) -> None:
    body = _body([_item(bank.questions[0])], settings=_settings(presetKey="fancy"))
    response = await client.post("/papers", json=body, headers=_auth(mint_token))
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"


async def test_duplicate_section_id_is_422(
    client: AsyncClient, bank: SeededQuestions, mint_token: MintTokenFn
) -> None:
    section = {"id": "choice", "title": "选择题", "acceptedTypes": ["single"], "defaultScore": 4}
    body = _body([_item(bank.questions[0])], settings=_settings(sections=[section, section]))
    response = await client.post("/papers", json=body, headers=_auth(mint_token))
    assert response.status_code == 422, response.text


async def test_duplicate_or_empty_accepted_types_is_422(
    client: AsyncClient, bank: SeededQuestions, mint_token: MintTokenFn
) -> None:
    for accepted in ([], ["single", "single"]):
        section = {"id": "choice", "title": "选择题", "acceptedTypes": accepted, "defaultScore": 4}
        body = _body([_item(bank.questions[0])], settings=_settings(sections=[section]))
        response = await client.post("/papers", json=body, headers=_auth(mint_token))
        assert response.status_code == 422, (accepted, response.text)


# ── R8：可用性 ────────────────────────────────────────────────────────────────


async def test_question_not_in_bank_is_unavailable(
    client: AsyncClient, bank: SeededQuestions, mint_token: MintTokenFn, session_factory: SessionFactory
) -> None:
    q1, q2, _ = bank.questions
    await _set_status(session_factory, q2, QuestionStatus.PENDING)
    response = await client.post("/papers", json=_body([_item(q1), _item(q2)]), headers=_auth(mint_token))
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "paper_question_unavailable"
    assert response.json()["extra"]["questionIds"] == [str(q2.id)]


async def test_foreign_or_missing_question_is_unavailable(
    client: AsyncClient, bank: SeededQuestions, mint_token: MintTokenFn
) -> None:
    missing = uuid4()
    body = _body(
        [_item(bank.other_question), {"questionId": str(missing), "sectionId": "choice", "score": 4}]
    )
    response = await client.post("/papers", json=body, headers=_auth(mint_token))
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "paper_question_unavailable"
    assert set(response.json()["extra"]["questionIds"]) == {str(bank.other_question.id), str(missing)}


async def test_saved_item_that_left_the_bank_can_be_saved_again(
    client: AsyncClient, bank: SeededQuestions, mint_token: MintTokenFn, session_factory: SessionFactory
) -> None:
    q1, q2, _ = bank.questions
    body = _body([_item(q1), _item(q2)])
    paper = await _create(client, mint_token, body)
    await _set_status(session_factory, q2, QuestionStatus.PENDING)

    saved = await client.put(f"/papers/{paper['id']}", json=body, headers=_auth(mint_token))
    assert saved.status_code == 200, saved.text

    got = (await client.get(f"/papers/{paper['id']}", headers=_auth(mint_token))).json()
    assert [i["inBank"] for i in got["items"]] == [True, False]


async def test_non_main_merge_member_cannot_be_added(
    client: AsyncClient,
    bank: SeededQuestions,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    q1, q2, _ = bank.questions
    async with session_factory() as session:
        group = QuestionMergeGroup(
            tenant_id=seeded_teacher.home_tenant.id,
            owner_id=seeded_teacher.user.id,
            fingerprint="f" * 64,
            main_question_id=q1.id,
        )
        session.add(group)
        await session.flush()
        await session.execute(
            update(Question).where(Question.id.in_([q1.id, q2.id])).values(merge_group_id=group.id)
        )
        await session.commit()

    response = await client.post("/papers", json=_body([_item(q2)]), headers=_auth(mint_token))
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "paper_question_unavailable"
    assert response.json()["extra"]["questionIds"] == [str(q2.id)]

    ok = await client.post("/papers", json=_body([_item(q1)]), headers=_auth(mint_token))
    assert ok.status_code == 201, ok.text


async def test_material_members_separated_by_another_question_is_422(
    client: AsyncClient,
    bank: SeededQuestions,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    q1, q2, q3 = bank.questions
    async with session_factory() as session:
        material = QuestionMaterial(
            tenant_id=seeded_teacher.home_tenant.id,
            document_id=bank.document.id,
            section_id=q1.section_id,
            content="阅读材料",
            page_number=1,
            regions=[],
        )
        session.add(material)
        await session.flush()
        for order, question in enumerate((q1, q2)):
            await session.execute(
                update(Question)
                .where(Question.id == question.id)
                .values(material_id=material.id, material_order=order)
            )
        await session.commit()

    response = await client.post(
        "/papers", json=_body([_item(q1), _item(q3), _item(q2)]), headers=_auth(mint_token)
    )
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"
    assert response.json()["extra"]["reason"] == "material_not_contiguous"

    ok = await client.post(
        "/papers", json=_body([_item(q3), _item(q1), _item(q2)]), headers=_auth(mint_token)
    )
    assert ok.status_code == 201, ok.text


# ── 跨租户 ────────────────────────────────────────────────────────────────────


async def test_foreign_paper_is_404_everywhere(
    client: AsyncClient,
    bank: SeededQuestions,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    async with session_factory() as session:
        foreign = Paper(tenant_id=seeded_teacher.other_tenant.id, title="他校卷", subtitle="", settings={})
        session.add(foreign)
        await session.commit()
    headers = _auth(mint_token)
    url = f"/papers/{foreign.id}"
    assert (await client.get(url, headers=headers)).status_code == 404
    assert (await client.put(url, json=_body([_item(bank.questions[0])]), headers=headers)).status_code == 404
    assert (await client.patch(url, json={"title": "新名"}, headers=headers)).status_code == 404
    assert (await client.delete(url, headers=headers)).status_code == 404
    assert (await client.post(f"{url}/copy", headers=headers)).status_code == 404
    assert (await client.get(f"/papers/{uuid4()}", headers=headers)).status_code == 404


# ── PATCH：改名 / 移动 ────────────────────────────────────────────────────────


async def test_patch_title_keeps_folder_and_null_moves_to_root(
    client: AsyncClient,
    bank: SeededQuestions,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    async with session_factory() as session:
        folder = PaperFolder(tenant_id=seeded_teacher.home_tenant.id, parent_id=None, name="期末")
        session.add(folder)
        await session.commit()
    paper = await _create(
        client, mint_token, {**_body([_item(bank.questions[0])]), "folderId": str(folder.id)}
    )
    url = f"/papers/{paper['id']}"

    renamed = await client.patch(url, json={"title": "  新名  "}, headers=_auth(mint_token))
    assert renamed.status_code == 200, renamed.text
    assert renamed.json()["title"] == "新名"
    assert renamed.json()["folderId"] == str(folder.id)  # 缺省 = 不动
    assert renamed.json()["questionCount"] == 1

    moved = await client.patch(url, json={"folderId": None}, headers=_auth(mint_token))
    assert moved.status_code == 200, moved.text
    assert moved.json()["folderId"] is None  # 显式 null = 移到根
    assert moved.json()["title"] == "新名"

    back = await client.patch(url, json={"folderId": str(folder.id)}, headers=_auth(mint_token))
    assert back.json()["folderId"] == str(folder.id)


async def test_patch_empty_title_is_422(
    client: AsyncClient, bank: SeededQuestions, mint_token: MintTokenFn
) -> None:
    paper = await _create(client, mint_token, _body([_item(bank.questions[0])]))
    for title in ("   ", None):
        response = await client.patch(
            f"/papers/{paper['id']}", json={"title": title}, headers=_auth(mint_token)
        )
        assert response.status_code == 422, (title, response.text)


async def test_patch_foreign_folder_is_404(
    client: AsyncClient,
    bank: SeededQuestions,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    async with session_factory() as session:
        foreign = PaperFolder(tenant_id=seeded_teacher.other_tenant.id, parent_id=None, name="他校")
        session.add(foreign)
        await session.commit()
    paper = await _create(client, mint_token, _body([_item(bank.questions[0])]))
    response = await client.patch(
        f"/papers/{paper['id']}", json={"folderId": str(foreign.id)}, headers=_auth(mint_token)
    )
    assert response.status_code == 404, response.text


# ── 复制 ──────────────────────────────────────────────────────────────────────


async def test_copy_paper(
    client: AsyncClient, bank: SeededQuestions, mint_token: MintTokenFn, session_factory: SessionFactory
) -> None:
    q1, q2, _ = bank.questions
    paper = await _create(
        client, mint_token, _body([_item(q2, score=3), _item(q1, section_id="answer", score=7.5)])
    )
    # 复制的是快照：原卷里的题后来离开题库，照样复制（R23 不做可用性校验）。
    await _set_status(session_factory, q1, QuestionStatus.PENDING)

    copied = await client.post(f"/papers/{paper['id']}/copy", headers=_auth(mint_token))
    assert copied.status_code == 201, copied.text
    summary = copied.json()
    assert summary["id"] != paper["id"]
    assert summary["title"] == "初中数学练习卷（副本）"
    assert summary["subtitle"] == paper["subtitle"]
    assert summary["questionCount"] == 2
    assert summary["totalScore"] == 10.5

    got = (await client.get(f"/papers/{summary['id']}", headers=_auth(mint_token))).json()
    assert got["settings"] == paper["settings"]
    assert [(i["questionId"], i["sectionId"], i["score"]) for i in got["items"]] == [
        (i["questionId"], i["sectionId"], i["score"]) for i in paper["items"]
    ]

    library = (await client.get("/paper-library", headers=_auth(mint_token))).json()
    assert {p["id"] for p in library["papers"]} == {paper["id"], summary["id"]}


async def test_copy_truncates_long_title(
    client: AsyncClient, bank: SeededQuestions, mint_token: MintTokenFn
) -> None:
    title = "卷" * 120
    paper = await _create(client, mint_token, _body([_item(bank.questions[0])], title=title))
    copied = (await client.post(f"/papers/{paper['id']}/copy", headers=_auth(mint_token))).json()
    assert copied["title"] == "卷" * 116 + "（副本）"
    assert len(copied["title"]) == 120


# ── 删除 ──────────────────────────────────────────────────────────────────────


async def test_delete_paper(client: AsyncClient, bank: SeededQuestions, mint_token: MintTokenFn) -> None:
    paper = await _create(client, mint_token, _body([_item(bank.questions[0])]))
    deleted = await client.delete(f"/papers/{paper['id']}", headers=_auth(mint_token))
    assert deleted.status_code == 204, deleted.text
    assert deleted.content == b""
    assert (await client.get(f"/papers/{paper['id']}", headers=_auth(mint_token))).status_code == 404


async def test_delete_assigned_paper_is_409(
    client: AsyncClient,
    bank: SeededQuestions,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    paper = await _create(client, mint_token, _body([_item(bank.questions[0])]))
    async with session_factory() as session:
        session.add(
            Assignment(
                tenant_id=seeded_teacher.home_tenant.id,
                paper_id=UUID(paper["id"]),
                title="作业",
                assignment_code=f"code-{paper['id']}",
            )
        )
        await session.commit()
    response = await client.delete(f"/papers/{paper['id']}", headers=_auth(mint_token))
    assert response.status_code == 409, response.text
    assert response.json()["code"] == "paper_assigned"
    assert (await client.get(f"/papers/{paper['id']}", headers=_auth(mint_token))).status_code == 200

    library = (await client.get("/paper-library", headers=_auth(mint_token))).json()
    assert library["papers"][0]["assignmentCount"] == 1


# ── R2：不合 v1 的旧设置 ──────────────────────────────────────────────────────


async def test_legacy_empty_settings_fall_back_to_classroom_quiz(
    client: AsyncClient,
    bank: SeededQuestions,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    q1, q2, _ = bank.questions
    async with session_factory() as session:
        paper = Paper(tenant_id=seeded_teacher.home_tenant.id, title="旧卷", subtitle=None, settings={})
        session.add(paper)
        await session.flush()
        session.add_all(
            [
                PaperItem(
                    tenant_id=paper.tenant_id,
                    paper_id=paper.id,
                    question_id=q1.id,
                    position=0,
                    section_id="main",
                    score=Decimal(3),
                ),
                PaperItem(
                    tenant_id=paper.tenant_id,
                    paper_id=paper.id,
                    question_id=q2.id,
                    position=1,
                    section_id="subjective",
                    score=Decimal("2.5"),
                ),
            ]
        )
        await session.commit()

    got = await client.get(f"/papers/{paper.id}", headers=_auth(mint_token))
    assert got.status_code == 200, got.text
    body = got.json()
    assert body["subtitle"] == ""
    assert body["settings"]["presetKey"] == "classroom_quiz"
    assert [s["id"] for s in body["settings"]["sections"]] == ["objective", "subjective"]
    assert [i["sectionId"] for i in body["items"]] == ["objective", "subjective"]
    assert body["totalScore"] == 5.5
