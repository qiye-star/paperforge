"""原卷归上传者所有（终审 C1，决策 E5）：同校别的老师列不到、读不到、改不了、删不掉。

``documents`` 的每一条按文档 id 的端点（含答案卷导入、文件票据的写分支）都走同一个归属谓词
（``jianti_api.document_access.owned_document_conditions``）：教师只能碰自己上传的文档，别人的一律 404
（列表里直接不出现）。个人租户的单个用户不受影响（他上传的就是他的）。
"""

from __future__ import annotations

from typing import NamedTuple
from uuid import UUID

import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import QuestionVisibility
from jianti_adapters.db.models.bank import Question
from jianti_adapters.db.models.identity import User
from jianti_adapters.db.models.ingestion import Document, Page
from jianti_domains.storage_keys import page_key
from tests.api.conftest import MintTokenFn, SeededTeacher
from tests.api.test_question_visibility import BBOX, _document, _question

SessionFactory = async_sessionmaker[AsyncSession]


class OwnEnv(NamedTuple):
    token_a: str
    token_b: str
    a_document: UUID
    a_section: UUID
    a_question: UUID
    b_document: UUID


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


@pytest_asyncio.fixture(loop_scope="session")
async def own_env(
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_second_teacher: User,
    mint_token: MintTokenFn,
) -> OwnEnv:
    home = seeded_teacher.home_tenant.id
    async with session_factory() as session:
        doc_a, sec_a = await _document(
            session, tenant_id=home, name="A 的卷", created_by=seeded_teacher.user.id
        )
        # 共享到校本的题也不让别人经由文档端点删掉 / 改掉。
        question = await _question(session, doc_a, sec_a, "1", visibility=QuestionVisibility.SCHOOL)
        # A 的卷有第 1 页：「B 拿 A 的卷当答案卷」那条若不被归属挡住，会走过页码校验去做后面的事。
        session.add(
            Page(
                tenant_id=home,
                document_id=doc_a.id,
                page_number=1,
                storage_key=page_key(doc_a.id, 1, "b" * 64, "png"),
                width=10,
                height=10,
            )
        )
        doc_b, _sec_b = await _document(
            session, tenant_id=home, name="B 的卷", created_by=seeded_second_teacher.id
        )
        await session.commit()
        return OwnEnv(
            token_a=mint_token(sub=seeded_teacher.user.casdoor_id),
            token_b=mint_token(sub=seeded_second_teacher.casdoor_id),
            a_document=doc_a.id,
            a_section=sec_a.id,
            a_question=question.id,
            b_document=doc_b.id,
        )


async def _list_ids(client: AsyncClient, token: str) -> set[str]:
    response = await client.get("/documents", headers=_auth(token))
    assert response.status_code == 200, response.text
    return {item["id"] for item in response.json()["items"]}


async def test_list_documents_only_shows_the_callers_uploads(client: AsyncClient, own_env: OwnEnv) -> None:
    assert await _list_ids(client, own_env.token_a) == {str(own_env.a_document)}
    assert await _list_ids(client, own_env.token_b) == {str(own_env.b_document)}


async def test_colleague_gets_404_on_every_document_scoped_read(client: AsyncClient, own_env: OwnEnv) -> None:
    doc = own_env.a_document
    for path in (
        f"/documents/{doc}",
        f"/documents/{doc}/sections",
        f"/documents/{doc}/progress",
        f"/documents/{doc}/review",
    ):
        response = await client.get(path, headers=_auth(own_env.token_b))
        assert response.status_code == 404, (path, response.text)
        assert response.json()["code"] == "not_found"
    assert (await client.get(f"/documents/{doc}", headers=_auth(own_env.token_a))).status_code == 200


async def test_colleague_cannot_delete_with_questions(
    client: AsyncClient, own_env: OwnEnv, session_factory: SessionFactory
) -> None:
    response = await client.post(
        f"/documents/{own_env.a_document}/delete",
        json={"mode": "with_questions"},
        headers=_auth(own_env.token_b),
    )
    assert response.status_code == 404, response.text
    async with session_factory() as session:
        assert await session.get(Document, own_env.a_document) is not None
        assert await session.get(Question, own_env.a_question) is not None

    ok = await client.post(
        f"/documents/{own_env.a_document}/delete",
        json={"mode": "with_questions"},
        headers=_auth(own_env.token_a),
    )
    assert ok.status_code == 200, ok.text


async def test_colleague_cannot_approve_requeue_or_insert_questions(
    client: AsyncClient, own_env: OwnEnv, session_factory: SessionFactory
) -> None:
    doc = own_env.a_document
    token_b = _auth(own_env.token_b)
    assert (await client.post(f"/documents/{doc}/approve", headers=token_b)).status_code == 404
    assert (await client.post(f"/documents/{doc}/queue", json={}, headers=token_b)).status_code == 404
    inserted = await client.post(
        f"/documents/{doc}/questions",
        json={
            "sectionId": str(own_env.a_section),
            "number": "9",
            "type": "answer",
            "stem": "B 插的题",
            "pageNumber": 1,
            "bbox": BBOX,
        },
        headers=token_b,
    )
    assert inserted.status_code == 404, inserted.text
    patched = await client.patch(
        f"/documents/{doc}/sections/{own_env.a_section}", json={"label": "B 改的"}, headers=token_b
    )
    assert patched.status_code == 404
    async with session_factory() as session:
        count = (
            await session.execute(
                select(func.count()).select_from(Question).where(Question.document_id == doc)
            )
        ).scalar_one()
    assert count == 1

    # 上传者本人照常能插题。
    ok = await client.post(
        f"/documents/{doc}/questions",
        json={
            "sectionId": str(own_env.a_section),
            "number": "9",
            "type": "answer",
            "stem": "A 插的题",
            "pageNumber": 1,
            "bbox": BBOX,
        },
        headers=_auth(own_env.token_a),
    )
    assert ok.status_code == 201, ok.text


async def test_colleague_cannot_get_upload_tickets_or_confirm_pages_for_the_document(
    client: AsyncClient, own_env: OwnEnv
) -> None:
    body = {
        "purpose": "page",
        "contentType": "image/png",
        "size": 1024,
        "documentId": str(own_env.a_document),
        "pageNumber": 1,
        "sha256": "a" * 64,
    }
    denied = await client.post("/files/upload-url", json=body, headers=_auth(own_env.token_b))
    assert denied.status_code == 404, denied.text
    allowed = await client.post("/files/upload-url", json=body, headers=_auth(own_env.token_a))
    assert allowed.status_code == 200, allowed.text

    confirm = await client.post(
        f"/documents/{own_env.a_document}/pages",
        json={
            "key": allowed.json()["key"],
            "pageNumber": 1,
            "contentType": "image/png",
            "width": 10,
            "height": 10,
            "checksum": "a" * 64,
        },
        headers=_auth(own_env.token_b),
    )
    assert confirm.status_code == 404, confirm.text


async def test_answer_import_into_or_from_a_colleagues_document_is_404(
    client: AsyncClient, own_env: OwnEnv
) -> None:
    # B 往 A 的卷里导答案：目标文档不归 B → 404。
    into = await client.post(
        f"/documents/{own_env.a_document}/answer-imports/batches",
        json={
            "sourceDocumentId": str(own_env.b_document),
            "sourceName": "答案",
            "pageNumbers": [1],
            "final": True,
        },
        headers=_auth(own_env.token_b),
    )
    assert into.status_code == 404, into.text
    # B 拿 A 的卷当答案卷导进自己的卷：来源文档不归 B → 404。
    source = await client.post(
        f"/documents/{own_env.b_document}/answer-imports/batches",
        json={
            "sourceDocumentId": str(own_env.a_document),
            "sourceName": "答案",
            "pageNumbers": [1],
            "final": True,
        },
        headers=_auth(own_env.token_b),
    )
    assert source.status_code == 404, source.text


async def test_personal_tenant_single_teacher_keeps_full_access(client: AsyncClient, own_env: OwnEnv) -> None:
    """上传者本人（个人租户里的唯一用户就是这种情形）：列表、详情、分节照常。"""
    token_a = _auth(own_env.token_a)
    assert (await client.get(f"/documents/{own_env.a_document}/sections", headers=token_a)).status_code == 200
    assert (await client.get(f"/documents/{own_env.a_document}/review", headers=token_a)).status_code == 200


async def test_reupload_of_a_colleagues_pdf_creates_the_callers_own_document(
    client: AsyncClient, own_env: OwnEnv, session_factory: SessionFactory
) -> None:
    """同一份 PDF 同校两位老师各传一次：各自得到自己的文档（按上传者去重，不把别人的文档 id 发给调用方）。"""
    body = {"name": "期中卷.pdf", "pageCount": 2, "checksum": "e" * 64}
    first = await client.post("/documents", json=body, headers=_auth(own_env.token_a))
    assert first.status_code == 200, first.text
    again = await client.post("/documents", json=body, headers=_auth(own_env.token_a))
    assert again.json() == {**first.json(), "dedup": True}

    other = await client.post("/documents", json=body, headers=_auth(own_env.token_b))
    assert other.status_code == 200, other.text
    assert other.json()["dedup"] is False
    assert other.json()["documentId"] != first.json()["documentId"]
    assert (
        await client.get(f"/documents/{other.json()['documentId']}", headers=_auth(own_env.token_b))
    ).status_code == 200
