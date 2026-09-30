"""``POST /papers/smart-fill``（docs/plan/12 Task 5，R16）。

候选池筛选规则（学科严格等于、年级非空且属于学段、不带材料）在
``jianti_adapters.bank.search_repository.fill_pool_conditions``，合并组排除与「未用过在前」排序在
``jianti_adapters.papers.smart_fill_repository.load_fill_candidates``，轮转分配算法本身在
``jianti_domains.papers.smart_fill``（见 tests/unit/test_smart_fill.py）——这里只测端点接线：候选池筛选
是否命中数据库、已选题与合并组排除、「用过的题排后面」、补不满的 shortfall、跨租户隔离、
``targetTotal`` 边界 422。
"""

from __future__ import annotations

from typing import Any
from uuid import UUID

import pytest
import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import DocumentStatus, QuestionStatus, QuestionType
from jianti_adapters.db.models.bank import Question, QuestionMaterial, QuestionMergeGroup
from jianti_adapters.db.models.ingestion import Document, DocumentSection
from jianti_adapters.db.models.papers import Paper, PaperItem
from tests.api.conftest import MintTokenFn, SeededTeacher

SessionFactory = async_sessionmaker[AsyncSession]

BBOX = {"x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0}


def _auth(mint_token: MintTokenFn) -> dict[str, str]:
    return {"Authorization": f"Bearer {mint_token()}"}


async def _document(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    subject: str,
    grade: str | None,
    created_by: UUID | None = None,
) -> Document:
    """``created_by``：上传者。docs/plan/14 A5 之后私人题只有有效创建者（题 / 文档的 ``created_by``）看得见，
    home 租户的卷都由 ``seeded_teacher`` 上传。"""
    document = Document(
        tenant_id=tenant_id,
        name=f"卷-{subject}-{grade}",
        mime_type="application/pdf",
        page_count=1,
        subject=subject,
        grade=grade,
        status=DocumentStatus.COMPLETE,
        created_by=created_by,
    )
    session.add(document)
    await session.flush()
    return document


async def _section(session: AsyncSession, *, tenant_id: UUID, document: Document) -> DocumentSection:
    section = DocumentSection(tenant_id=tenant_id, document_id=document.id, ordinal=1, label="第一节")
    session.add(section)
    await session.flush()
    return section


def _question(
    *,
    tenant_id: UUID,
    document: Document,
    section: DocumentSection,
    number: str,
    qtype: QuestionType,
    material_id: UUID | None = None,
) -> Question:
    return Question(
        tenant_id=tenant_id,
        document_id=document.id,
        section_id=section.id,
        number=number,
        type=qtype,
        stem=f"题目 {number}",
        page_number=1,
        bbox=BBOX,
        status=QuestionStatus.APPROVED,
        material_id=material_id,
    )


class SmartFillPool:
    def __init__(
        self,
        *,
        math_middle_single: list[Question],
        math_middle_answer: list[Question],
        english_middle_single: list[Question],
        math_high_single: list[Question],
        math_no_grade_single: Question,
        math_with_material_single: Question,
        other_tenant_single: Question,
    ) -> None:
        self.math_middle_single = math_middle_single
        self.math_middle_answer = math_middle_answer
        self.english_middle_single = english_middle_single
        self.math_high_single = math_high_single
        self.math_no_grade_single = math_no_grade_single
        self.math_with_material_single = math_with_material_single
        self.other_tenant_single = other_tenant_single


@pytest_asyncio.fixture
async def smart_fill_pool(session_factory: SessionFactory, seeded_teacher: SeededTeacher) -> SmartFillPool:
    """种子：数学初中单选 ×5、解答 ×2，英语单选 ×3，数学高中单选 ×2，空年级数学单选 ×1，

    带材料数学单选 ×1（brief Step 5），外加另一租户一道同样合格的题（跨租户隔离）。
    """
    home = seeded_teacher.home_tenant.id
    async with session_factory() as session:
        math_middle_doc = await _document(
            session, tenant_id=home, created_by=seeded_teacher.user.id, subject="数学", grade="初三"
        )
        math_middle_section = await _section(session, tenant_id=home, document=math_middle_doc)
        math_middle_single = [
            _question(
                tenant_id=home,
                document=math_middle_doc,
                section=math_middle_section,
                number=f"s{i}",
                qtype=QuestionType.SINGLE,
            )
            for i in range(5)
        ]
        math_middle_answer = [
            _question(
                tenant_id=home,
                document=math_middle_doc,
                section=math_middle_section,
                number=f"a{i}",
                qtype=QuestionType.ANSWER,
            )
            for i in range(2)
        ]

        english_doc = await _document(
            session, tenant_id=home, created_by=seeded_teacher.user.id, subject="英语", grade="初三"
        )
        english_section = await _section(session, tenant_id=home, document=english_doc)
        english_middle_single = [
            _question(
                tenant_id=home,
                document=english_doc,
                section=english_section,
                number=f"e{i}",
                qtype=QuestionType.SINGLE,
            )
            for i in range(3)
        ]

        high_doc = await _document(
            session, tenant_id=home, created_by=seeded_teacher.user.id, subject="数学", grade="高一"
        )
        high_section = await _section(session, tenant_id=home, document=high_doc)
        math_high_single = [
            _question(
                tenant_id=home,
                document=high_doc,
                section=high_section,
                number=f"h{i}",
                qtype=QuestionType.SINGLE,
            )
            for i in range(2)
        ]

        no_grade_doc = await _document(
            session, tenant_id=home, created_by=seeded_teacher.user.id, subject="数学", grade=None
        )
        no_grade_section = await _section(session, tenant_id=home, document=no_grade_doc)
        math_no_grade_single = _question(
            tenant_id=home,
            document=no_grade_doc,
            section=no_grade_section,
            number="ng",
            qtype=QuestionType.SINGLE,
        )

        material_doc = await _document(
            session, tenant_id=home, created_by=seeded_teacher.user.id, subject="数学", grade="初三"
        )
        material_section = await _section(session, tenant_id=home, document=material_doc)
        material = QuestionMaterial(
            tenant_id=home,
            document_id=material_doc.id,
            section_id=material_section.id,
            ordinal=0,
            content="阅读材料",
            page_number=1,
            regions=[],
        )
        session.add(material)
        await session.flush()
        math_with_material_single = _question(
            tenant_id=home,
            document=material_doc,
            section=material_section,
            number="m",
            qtype=QuestionType.SINGLE,
            material_id=material.id,
        )

        other = seeded_teacher.other_tenant.id
        other_doc = await _document(session, tenant_id=other, subject="数学", grade="初三")
        other_section = await _section(session, tenant_id=other, document=other_doc)
        other_tenant_single = _question(
            tenant_id=other, document=other_doc, section=other_section, number="o", qtype=QuestionType.SINGLE
        )

        session.add_all(
            [
                *math_middle_single,
                *math_middle_answer,
                *english_middle_single,
                *math_high_single,
                math_no_grade_single,
                math_with_material_single,
                other_tenant_single,
            ]
        )
        await session.commit()

        return SmartFillPool(
            math_middle_single=math_middle_single,
            math_middle_answer=math_middle_answer,
            english_middle_single=english_middle_single,
            math_high_single=math_high_single,
            math_no_grade_single=math_no_grade_single,
            math_with_material_single=math_with_material_single,
            other_tenant_single=other_tenant_single,
        )


_DEFAULT_SECTIONS: list[dict[str, Any]] = [
    {"id": "choice", "acceptedTypes": ["single"], "defaultScore": 4, "scoreSequence": []},
    {"id": "answer", "acceptedTypes": ["answer"], "defaultScore": 10, "scoreSequence": []},
]


def _body(
    *,
    target_total: float = 100,
    items: list[dict[str, Any]] | None = None,
    sections: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    return {
        "subject": "数学",
        "stage": "middle",
        "targetTotal": target_total,
        "sections": sections if sections is not None else _DEFAULT_SECTIONS,
        "items": items or [],
    }


async def _fill(client: AsyncClient, mint_token: MintTokenFn, body: dict[str, Any]) -> dict[str, Any]:
    response = await client.post("/papers/smart-fill", json=body, headers=_auth(mint_token))
    assert response.status_code == 200, response.text
    return dict(response.json())


# ── 候选池筛选 + 补不满 shortfall（brief 的手推例子） ──────────────────────────


async def test_worked_example_only_math_middle_candidates_fill_and_report_shortfall(
    client: AsyncClient, mint_token: MintTokenFn, smart_fill_pool: SmartFillPool
) -> None:
    """空卷、目标 100、``choice(单选,4)`` + ``answer(解答,10)`` → 补进 7 题（解答 2 + 单选 5）、

    ``total = 40``、``shortfall = 60``（brief §Step 5 worked example）。只有数学初中的题出现——
    英语、数学高中、空年级、带材料、跨租户的题一个都不出现。
    """
    out = await _fill(client, mint_token, _body(target_total=100))
    assert out["total"] == 40
    assert out["targetTotal"] == 100
    assert out["shortfall"] == 60
    assert len(out["additions"]) == 7
    section_ids = [a["sectionId"] for a in out["additions"]]
    assert section_ids.count("choice") == 5
    assert section_ids.count("answer") == 2

    returned_ids = {a["question"]["id"] for a in out["additions"]}
    excluded_ids = {
        str(smart_fill_pool.english_middle_single[0].id),
        str(smart_fill_pool.math_high_single[0].id),
        str(smart_fill_pool.math_no_grade_single.id),
        str(smart_fill_pool.math_with_material_single.id),
        str(smart_fill_pool.other_tenant_single.id),
    }
    assert returned_ids.isdisjoint(excluded_ids)
    allowed_pool = (*smart_fill_pool.math_middle_single, *smart_fill_pool.math_middle_answer)
    allowed_ids = {str(question.id) for question in allowed_pool}
    assert returned_ids <= allowed_ids


# ── 已选题与合并组排除 ─────────────────────────────────────────────────────────


async def test_selected_question_and_merge_group_members_excluded(
    client: AsyncClient,
    mint_token: MintTokenFn,
    smart_fill_pool: SmartFillPool,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    selected = smart_fill_pool.math_middle_single[0]
    partner = smart_fill_pool.math_middle_single[1]
    async with session_factory() as session:
        group = QuestionMergeGroup(
            tenant_id=seeded_teacher.home_tenant.id,
            owner_id=seeded_teacher.user.id,
            fingerprint="fp-smart-fill-test",
            main_question_id=partner.id,
        )
        session.add(group)
        await session.flush()
        await session.execute(
            update(Question).where(Question.id.in_([selected.id, partner.id])).values(merge_group_id=group.id)
        )
        await session.commit()

    body = _body(
        target_total=1000,
        items=[{"questionId": str(selected.id), "sectionId": "choice", "score": 4}],
        sections=[{"id": "choice", "acceptedTypes": ["single"], "defaultScore": 4, "scoreSequence": []}],
    )
    out = await _fill(client, mint_token, body)
    returned_ids = {a["question"]["id"] for a in out["additions"]}
    assert str(selected.id) not in returned_ids  # 已选，不会再被补一次
    assert str(partner.id) not in returned_ids  # 合并组成员，即使自己是卡片也排除
    remaining = {str(q.id) for q in smart_fill_pool.math_middle_single[2:]}
    assert returned_ids == remaining


# ── 用过的题排后面 ────────────────────────────────────────────────────────────


async def test_questions_used_in_another_paper_are_ordered_last(
    client: AsyncClient,
    mint_token: MintTokenFn,
    smart_fill_pool: SmartFillPool,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    used = smart_fill_pool.math_middle_single[2]
    async with session_factory() as session:
        paper = Paper(
            tenant_id=seeded_teacher.home_tenant.id,
            title="别的卷",
            subtitle="",
            settings={
                "version": 1,
                "presetKey": "classroom_quiz",
                "subject": "数学",
                "stage": "middle",
                "columns": 1,
                "showCandidateInfo": True,
                "notice": "",
                "sections": [
                    {
                        "id": "s",
                        "title": "题",
                        "acceptedTypes": ["single"],
                        "defaultScore": 4,
                        "scoreSequence": [],
                    }
                ],
            },
        )
        session.add(paper)
        await session.flush()
        session.add(
            PaperItem(
                tenant_id=seeded_teacher.home_tenant.id,
                paper_id=paper.id,
                question_id=used.id,
                position=0,
                score=4,
                section_id="s",
            )
        )
        await session.commit()

    body = _body(
        target_total=20,
        sections=[{"id": "choice", "acceptedTypes": ["single"], "defaultScore": 4, "scoreSequence": []}],
    )
    out = await _fill(client, mint_token, body)
    assert out["shortfall"] == 0
    assert len(out["additions"]) == 5
    assert out["additions"][-1]["question"]["id"] == str(used.id)


# ── targetTotal 边界 ──────────────────────────────────────────────────────────


@pytest.mark.parametrize("target_total", [0, 1001])
async def test_target_total_out_of_range_is_422(
    client: AsyncClient, mint_token: MintTokenFn, target_total: float, seeded_teacher: SeededTeacher
) -> None:
    body = _body(target_total=target_total)
    response = await client.post("/papers/smart-fill", json=body, headers=_auth(mint_token))
    assert response.status_code == 422, response.text
