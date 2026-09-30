"""``GET /documents/{id}/review`` 的 10d 增量（docs/rebuild/10d §1.3）与 regions 端点的 ``source``。

覆盖：

- ``regions[*].source`` 原样带出（管道写的 ``auto_text``）；
- ``answerRegions`` 从 ``source=text`` 变体载荷的 ``spans`` 里读 ``part=answer`` 的段，坏数据丢弃；
- ``diagnostics``：路径 A 的两种诊断按节名/题号解析出 ``sectionId``/``questionId``；有文字层结果时
  ``vision_only`` 的题报 ``vision_extra``；有框的卷里一个框都没有的页报 ``page_without_boxes``；
- ``PUT /questions/{id}/regions`` 写的框一律 ``manual``。

断言全部打 HTTP 响应体——这个端点的契约就是那份 JSON。
"""

from __future__ import annotations

from typing import Any, NamedTuple, cast
from uuid import UUID

import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import (
    ContentKind,
    DocumentStatus,
    ExtractionAgreement,
    ExtractionRunStatus,
    ExtractionVariantSource,
    QuestionStatus,
    QuestionType,
    RegionSource,
)
from jianti_adapters.db.models.bank import Question, QuestionExtractionVariant, QuestionRegion
from jianti_adapters.db.models.ingestion import Document, DocumentSection, ExtractionRun, Page
from jianti_domains.storage_keys import page_key
from tests.api.conftest import MintTokenFn, SeededTeacher

_SHA = "b" * 64
_QUESTION_BOX = {"x": 5.0, "y": 10.0, "width": 90.0, "height": 20.0}
_ANSWER_BOX = {"x": 5.0, "y": 31.0, "width": 90.0, "height": 8.0}


def _auth_headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


class Seeded10d(NamedTuple):
    document_id: UUID
    section_id: UUID
    boxed_question_id: UUID
    extra_question_id: UUID


@pytest_asyncio.fixture(loop_scope="session")
async def seeded_10d(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> Seeded10d:
    """一份 2 页、1 节、2 题的文档：第 1 题有 auto_text 框 + 答案区 span，第 2 题是视觉补报（无框）；
    第 2 页一个框都没有；路径 A 带两条诊断（一条能定位到第 1 题，一条节名对不上）。"""
    home = seeded_teacher.home_tenant.id
    async with session_factory() as session:
        document = Document(
            tenant_id=home,
            created_by=seeded_teacher.user.id,
            name="10d 样卷",
            mime_type="application/pdf",
            page_count=2,
            status=DocumentStatus.REVIEWING,
            content_kind=ContentKind.WITH_ANSWERS,
            text_parse_result={
                "source": "text",
                "sections": [{"ordinal": 1, "label": "英语部分"}],
                "questions": [],
                "diagnostics": [
                    {
                        "kind": "swallowed_question",
                        "sectionLabel": "英语部分",
                        "number": "1",
                        "pageNumber": 1,
                        "y": 60.0,
                        "text": "正确答案:",
                    },
                    {
                        "kind": "unrecognized_anchor",
                        "sectionLabel": "不存在的节",
                        "number": "7",
                        "pageNumber": 2,
                        "y": 12.5,
                        "text": "7.1.下列小数中",
                    },
                    {"kind": "not_a_kind", "pageNumber": 1},
                ],
            },
        )
        session.add(document)
        await session.flush()
        pages = [
            Page(
                tenant_id=home,
                document_id=document.id,
                page_number=number,
                storage_key=page_key(document.id, number, _SHA, "jpg"),
                width=1000,
                height=1400,
                status="ready",
            )
            for number in (1, 2)
        ]
        session.add_all(pages)
        await session.flush()
        session.add_all(
            [
                ExtractionRun(
                    tenant_id=home,
                    document_id=document.id,
                    page_id=page.id,
                    page_number=page.page_number,
                    provider="openai",
                    model="gpt-4o",
                    status=ExtractionRunStatus.COMPLETE,
                )
                for page in pages
            ]
        )
        section = DocumentSection(
            tenant_id=home, document_id=document.id, ordinal=1, label="英语部分", is_question_section=True
        )
        session.add(section)
        await session.flush()

        def _question(number: str) -> Question:
            return Question(
                tenant_id=home,
                document_id=document.id,
                section_id=section.id,
                number=number,
                type=QuestionType.SINGLE,
                stem=f"题目 {number}",
                answer="A",
                page_number=1,
                bbox=_QUESTION_BOX,
                status=QuestionStatus.PENDING,
                needs_human_review=True,
                confidence=0.9,
            )

        boxed, extra = _question("1"), _question("2")
        session.add_all([boxed, extra])
        await session.flush()
        spans: list[Any] = [
            {"pageNumber": 1, "part": "question", "bbox": _QUESTION_BOX},
            {"pageNumber": 1, "part": "answer", "bbox": _ANSWER_BOX},
            {"pageNumber": 1, "part": "answer", "bbox": {"x": 1}},  # 坏数据：丢弃
        ]
        session.add_all(
            [
                QuestionExtractionVariant(
                    tenant_id=home,
                    question_id=boxed.id,
                    source=ExtractionVariantSource.TEXT,
                    payload={"stem": boxed.stem, "spans": spans},
                    agreement=ExtractionAgreement.BOTH_AGREE,
                ),
                QuestionExtractionVariant(
                    tenant_id=home,
                    question_id=extra.id,
                    source=ExtractionVariantSource.VISION,
                    payload={"stem": extra.stem},
                    agreement=ExtractionAgreement.VISION_ONLY,
                ),
                QuestionRegion(
                    tenant_id=home,
                    question_id=boxed.id,
                    page_id=pages[0].id,
                    page_number=1,
                    bbox=_QUESTION_BOX,
                    position=0,
                    source=RegionSource.AUTO_TEXT,
                ),
            ]
        )
        await session.commit()
        return Seeded10d(
            document_id=document.id,
            section_id=section.id,
            boxed_question_id=boxed.id,
            extra_question_id=extra.id,
        )


async def _review(client: AsyncClient, token: str, document_id: UUID) -> dict[str, Any]:
    response = await client.get(f"/documents/{document_id}/review", headers=_auth_headers(token))
    assert response.status_code == 200, response.text
    return cast(dict[str, Any], response.json())


def _question(body: dict[str, Any], question_id: UUID) -> dict[str, Any]:
    return next(
        question
        for section in body["sections"]
        for question in section["questions"]
        if question["id"] == str(question_id)
    )


async def test_review_regions_carry_their_source_and_answer_regions_come_from_the_text_variant(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, seeded_10d: Seeded10d
) -> None:
    body = await _review(client, mint_token(sub=seeded_teacher.user.casdoor_id), seeded_10d.document_id)
    boxed = _question(body, seeded_10d.boxed_question_id)
    assert [(r["pageNumber"], r["source"]) for r in boxed["regions"]] == [(1, "auto_text")]
    # 10e：这份文档没有 part=answer 的 region 行（10d 时代识别的），答案区回退到变体载荷，
    # source 记 auto_text。
    assert boxed["answerRegions"] == [{"pageNumber": 1, "bbox": _ANSWER_BOX, "source": "auto_text"}]
    assert _question(body, seeded_10d.extra_question_id)["answerRegions"] == []


async def test_review_diagnostics_cover_parse_vision_extra_and_boxless_pages(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, seeded_10d: Seeded10d
) -> None:
    body = await _review(client, mint_token(sub=seeded_teacher.user.casdoor_id), seeded_10d.document_id)
    summary = [
        (d["kind"], d["pageNumber"], d["sectionId"], d["questionId"], d["number"])
        for d in body["diagnostics"]
    ]
    section_id, boxed, extra = (
        str(seeded_10d.section_id),
        str(seeded_10d.boxed_question_id),
        str(seeded_10d.extra_question_id),
    )
    assert summary == [
        # 同页按 y 排序：计算出来的 vision_extra 没有 y（排最前），路径 A 的诊断带 y。
        ("vision_extra", 1, section_id, extra, "2"),
        ("swallowed_question", 1, section_id, boxed, "1"),
        ("page_without_boxes", 2, None, None, None),
        ("unrecognized_anchor", 2, None, None, "7"),
    ]
    unrecognized = body["diagnostics"][-1]
    assert (unrecognized["text"], unrecognized["y"], unrecognized["sectionLabel"]) == (
        "7.1.下列小数中",
        12.5,
        "不存在的节",
    )


async def test_regions_written_through_the_endpoint_are_manual(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, seeded_10d: Seeded10d
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.put(
        f"/questions/{seeded_10d.boxed_question_id}/regions",
        json={"regions": [{"pageNumber": 1, "bbox": {"x": 1.0, "y": 50.0, "width": 40.0, "height": 10.0}}]},
        headers=_auth_headers(token),
    )
    assert response.status_code == 200, response.text
    assert [r["source"] for r in response.json()["regions"]] == ["manual"]
    body = await _review(client, token, seeded_10d.document_id)
    assert [r["source"] for r in _question(body, seeded_10d.boxed_question_id)["regions"]] == ["manual"]
