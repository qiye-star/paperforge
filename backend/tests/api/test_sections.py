"""``GET /documents/{id}/sections``、``PATCH /documents/{id}/sections/{section_id}`` ——

阶段 10「分节查看与调整」（docs/rebuild/10 §2.4c，实施计划 §1.2）。

覆盖：``missingNumbers`` 对种下的缺号正确（服务端算，来自 ``section_gaps()``）/非法题号不
参与缺号/页码范围字段透出/label·subject·isQuestionSection 三个字段的**孤立**局部更新
（其余字段不动）/分节跨文档或跨租户一律 404/显式 null 的 422 与可空字段的清空语义。

本文件刻意**不测**"有题目的节不能标记为非题目节"——那条由客户端禁用控件实现（计划 §3.6），
服务端没有这条约束，见任务报告。
"""

from __future__ import annotations

from typing import NamedTuple
from uuid import UUID, uuid4

import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import QuestionStatus, QuestionType
from jianti_adapters.db.models.bank import Question
from jianti_adapters.db.models.ingestion import Document, DocumentSection
from tests.api.conftest import MintTokenFn, SeededQuestions, SeededTeacher


def _auth_headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


_BBOX = {"x": 0.0, "y": 0.0, "width": 10.0, "height": 10.0}


class SeededSectionGap(NamedTuple):
    """home 租户文档里的第二个分节：题号 1、3 与一个非法题号 ``5-1``。

    合法题号集合是 {1, 3} → 缺号恰为 ``[2]``；非法题号 ``5-1`` 不参与缺号计算（与
    ``document_section_integrity`` 视图的 ``invalid_numbers`` 分列语义一致）。
    """

    section: DocumentSection
    document: Document


@pytest_asyncio.fixture(loop_scope="session")
async def seeded_section_gap(
    session_factory: async_sessionmaker[AsyncSession], seeded_questions: SeededQuestions
) -> SeededSectionGap:
    async with session_factory() as session:
        document = (
            await session.execute(select(Document).where(Document.id == seeded_questions.document.id))
        ).scalar_one()
        section = DocumentSection(
            tenant_id=document.tenant_id,
            document_id=document.id,
            ordinal=2,
            label="第二节",
            subject="数学",
        )
        session.add(section)
        await session.flush()
        for number in ("1", "3", "5-1"):
            session.add(
                Question(
                    tenant_id=document.tenant_id,
                    document_id=document.id,
                    section_id=section.id,
                    number=number,
                    type=QuestionType.SINGLE,
                    stem=f"补题 {number}",
                    page_number=1,
                    bbox=_BBOX,
                    status=QuestionStatus.PENDING,
                )
            )
        await session.commit()
        return SeededSectionGap(section=section, document=document)


# ── GET /documents/{id}/sections ─────────────────────────────


async def test_list_sections_returns_missing_numbers_for_seeded_gap(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_section_gap: SeededSectionGap,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(
        f"/documents/{seeded_questions.document.id}/sections", headers=_auth_headers(token)
    )
    assert response.status_code == 200, response.text
    body = response.json()

    assert [section["ordinal"] for section in body] == [1, 2]
    first, second = body

    # 第一个分节（seed 的 1/2/3）没有缺号。
    assert first["label"] == "第一节"
    assert first["missingNumbers"] == []

    # 第二个分节：合法题号 {1,3} → 缺 2；非法题号 5-1 不进缺号。
    assert second["id"] == str(seeded_section_gap.section.id)
    assert second["missingNumbers"] == [2]
    assert second["isQuestionSection"] is True
    # 页码范围字段透出（分节模型有 page_from/page_to，seed 未填 → null）。
    assert second["pageFrom"] is None
    assert second["pageTo"] is None


async def test_list_sections_reports_page_range(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    async with session_factory() as session:
        section = (
            await session.execute(
                select(DocumentSection).where(
                    DocumentSection.document_id == seeded_questions.document.id
                )
            )
        ).scalar_one()
        section.page_from = 1
        section.page_to = 4
        await session.commit()

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(
        f"/documents/{seeded_questions.document.id}/sections", headers=_auth_headers(token)
    )
    assert response.status_code == 200
    assert response.json()[0]["pageFrom"] == 1
    assert response.json()[0]["pageTo"] == 4


async def test_list_sections_cross_tenant_document_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(
        f"/documents/{seeded_questions.other_document.id}/sections", headers=_auth_headers(token)
    )
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_list_sections_without_token_is_unauthenticated(
    client: AsyncClient, seeded_questions: SeededQuestions
) -> None:
    response = await client.get(f"/documents/{seeded_questions.document.id}/sections")
    assert response.status_code == 401


# ── PATCH /documents/{id}/sections/{section_id} ──────────────


async def _section_state(
    session_factory: async_sessionmaker[AsyncSession], section_id: UUID
) -> DocumentSection:
    async with session_factory() as session:
        return (
            await session.execute(select(DocumentSection).where(DocumentSection.id == section_id))
        ).scalar_one()


async def test_patch_section_label_only_leaves_subject_and_flag_untouched(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    target = seeded_questions.document
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    # 先把 subject 设成非默认值、flag 设成 False，好验证只改 label 时它们不动。
    async with session_factory() as session:
        row = (
            await session.execute(
                select(DocumentSection).where(DocumentSection.document_id == target.id)
            )
        ).scalar_one()
        row.subject = "数学"
        row.is_question_section = True
        await session.commit()
        section_id = row.id

    response = await client.patch(
        f"/documents/{target.id}/sections/{section_id}",
        headers=_auth_headers(token),
        json={"label": "改后的节名"},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["label"] == "改后的节名"
    assert body["subject"] == "数学"
    assert body["isQuestionSection"] is True

    row = await _section_state(session_factory, section_id)
    assert row.label == "改后的节名"
    assert row.subject == "数学"
    assert row.is_question_section is True


async def test_patch_section_subject_only_leaves_label_and_flag_untouched(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    target = seeded_questions.document
    async with session_factory() as session:
        row = (
            await session.execute(
                select(DocumentSection).where(DocumentSection.document_id == target.id)
            )
        ).scalar_one()
        row.is_question_section = False
        await session.commit()
        section_id = row.id
        original_label = row.label

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/documents/{target.id}/sections/{section_id}",
        headers=_auth_headers(token),
        json={"subject": "物理"},
    )
    assert response.status_code == 200, response.text
    assert response.json()["subject"] == "物理"
    assert response.json()["label"] == original_label
    assert response.json()["isQuestionSection"] is False

    row = await _section_state(session_factory, section_id)
    assert row.subject == "物理"
    assert row.label == original_label
    assert row.is_question_section is False


async def test_patch_section_explicit_null_subject_clears_it(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """``subject`` 是可空列——显式 ``null`` 是"清空"，与"省略=不动"不同。"""
    target = seeded_questions.document
    async with session_factory() as session:
        row = (
            await session.execute(
                select(DocumentSection).where(DocumentSection.document_id == target.id)
            )
        ).scalar_one()
        row.subject = "数学"
        await session.commit()
        section_id = row.id

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/documents/{target.id}/sections/{section_id}",
        headers=_auth_headers(token),
        json={"subject": None},
    )
    assert response.status_code == 200, response.text
    assert response.json()["subject"] is None
    assert (await _section_state(session_factory, section_id)).subject is None


async def test_patch_section_is_question_section_only(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    target = seeded_questions.document
    async with session_factory() as session:
        row = (
            await session.execute(
                select(DocumentSection).where(DocumentSection.document_id == target.id)
            )
        ).scalar_one()
        row.subject = "数学"
        await session.commit()
        section_id = row.id
        original_label = row.label

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/documents/{target.id}/sections/{section_id}",
        headers=_auth_headers(token),
        json={"isQuestionSection": False},
    )
    assert response.status_code == 200, response.text
    assert response.json()["isQuestionSection"] is False
    assert response.json()["label"] == original_label
    assert response.json()["subject"] == "数学"

    row = await _section_state(session_factory, section_id)
    assert row.is_question_section is False
    assert row.label == original_label
    assert row.subject == "数学"


async def test_patch_section_rejects_explicit_null_label(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    target = seeded_questions.document
    async with session_factory() as session:
        row = (
            await session.execute(
                select(DocumentSection).where(DocumentSection.document_id == target.id)
            )
        ).scalar_one()
        section_id = row.id

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/documents/{target.id}/sections/{section_id}",
        headers=_auth_headers(token),
        json={"label": None},
    )
    assert response.status_code == 422


async def test_patch_section_of_another_document_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """同一租户的另一份文档的分节——不能借本路径 id 蹭到。"""
    async with session_factory() as session:
        other_doc = Document(
            tenant_id=seeded_teacher.home_tenant.id,
            name="同租户另一份卷",
            mime_type="application/pdf",
            page_count=1,
        )
        session.add(other_doc)
        await session.flush()
        other_section = DocumentSection(
            tenant_id=seeded_teacher.home_tenant.id,
            document_id=other_doc.id,
            ordinal=1,
            label="别的文档的节",
        )
        session.add(other_section)
        await session.commit()
        other_section_id = other_section.id

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/documents/{seeded_questions.document.id}/sections/{other_section_id}",
        headers=_auth_headers(token),
        json={"label": "不该改到"},
    )
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_patch_section_cross_tenant_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    async with session_factory() as session:
        foreign_section_id = (
            await session.execute(
                select(DocumentSection.id).where(
                    DocumentSection.document_id == seeded_questions.other_document.id
                )
            )
        ).scalar_one()

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/documents/{seeded_questions.other_document.id}/sections/{foreign_section_id}",
        headers=_auth_headers(token),
        json={"label": "越权"},
    )
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_patch_missing_section_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/documents/{seeded_questions.document.id}/sections/{uuid4()}",
        headers=_auth_headers(token),
        json={"label": "不存在"},
    )
    assert response.status_code == 404


async def test_patch_section_without_token_is_unauthenticated(
    client: AsyncClient, seeded_questions: SeededQuestions
) -> None:
    response = await client.patch(
        f"/documents/{seeded_questions.document.id}/sections/{uuid4()}", json={"label": "x"}
    )
    assert response.status_code == 401
