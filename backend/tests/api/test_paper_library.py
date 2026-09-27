"""``GET /paper-library``（docs/plan/12 Task 2）：文件夹树（``paperCount`` = 直属试卷数）+ 试卷摘要

（题数、总分、预设、分栏、学科、学段、已布置次数），按 ``updatedAt`` 降序；只看本租户。
"""

from __future__ import annotations

from datetime import timedelta
from decimal import Decimal
from typing import Any

from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.models.papers import Paper, PaperFolder, PaperItem
from jianti_adapters.db.models.teaching import Assignment
from jianti_core.time import now
from tests.api.conftest import MintTokenFn, SeededQuestions, SeededTeacher

SessionFactory = async_sessionmaker[AsyncSession]


def _auth(mint_token: MintTokenFn) -> dict[str, str]:
    return {"Authorization": f"Bearer {mint_token()}"}


def _settings(**overrides: Any) -> dict[str, Any]:
    settings: dict[str, Any] = {
        "version": 1,
        "presetKey": "gaokao_math",
        "subject": "数学",
        "stage": "high",
        "columns": 2,
        "showCandidateInfo": False,
        "notice": "",
        "sections": [
            {
                "id": "choice",
                "title": "选择题",
                "acceptedTypes": ["single"],
                "defaultScore": 5,
                "scoreSequence": [],
            }
        ],
    }
    settings.update(overrides)
    return settings


async def test_library_folders_and_summaries(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    home = seeded_teacher.home_tenant.id
    q1, q2, q3 = seeded_questions.questions
    base = now()
    async with session_factory() as session:
        top = PaperFolder(tenant_id=home, parent_id=None, name="期中")
        session.add(top)
        await session.flush()
        child = PaperFolder(tenant_id=home, parent_id=top.id, name="一班")
        empty = PaperFolder(tenant_id=home, parent_id=None, name="空的")
        foreign_folder = PaperFolder(tenant_id=seeded_teacher.other_tenant.id, parent_id=None, name="他校")
        session.add_all([child, empty, foreign_folder])
        await session.flush()

        root_paper = Paper(
            tenant_id=home,
            title="根目录卷",
            subtitle="",
            settings=_settings(),
            updated_at=base - timedelta(hours=2),
        )
        top_paper = Paper(
            tenant_id=home,
            title="期中卷",
            subtitle="副",
            folder_id=top.id,
            settings=_settings(presetKey="zhongkao_math", stage="middle", columns=1, subject="物理"),
            updated_at=base,
        )
        child_paper = Paper(
            tenant_id=home,
            title="一班卷",
            subtitle=None,
            folder_id=child.id,
            settings={},
            updated_at=base - timedelta(hours=1),
        )
        foreign_paper = Paper(
            tenant_id=seeded_teacher.other_tenant.id, title="他校卷", subtitle="", settings={}
        )
        session.add_all([root_paper, top_paper, child_paper, foreign_paper])
        await session.flush()

        session.add_all(
            [
                PaperItem(
                    tenant_id=home,
                    paper_id=top_paper.id,
                    question_id=q1.id,
                    position=0,
                    section_id="choice",
                    score=Decimal("2.5"),
                ),
                PaperItem(
                    tenant_id=home,
                    paper_id=top_paper.id,
                    question_id=q2.id,
                    position=1,
                    section_id="choice",
                    score=Decimal(4),
                ),
                PaperItem(
                    tenant_id=home,
                    paper_id=child_paper.id,
                    question_id=q3.id,
                    position=0,
                    section_id="objective",
                    score=Decimal(5),
                ),
                Assignment(tenant_id=home, paper_id=top_paper.id, title="作业一", assignment_code="lib-a1"),
                Assignment(tenant_id=home, paper_id=top_paper.id, title="作业二", assignment_code="lib-a2"),
            ]
        )
        await session.commit()

    response = await client.get("/paper-library", headers=_auth(mint_token))
    assert response.status_code == 200, response.text
    body = response.json()

    folders = {folder["id"]: folder for folder in body["folders"]}
    assert set(folders) == {str(top.id), str(child.id), str(empty.id)}
    assert folders[str(top.id)] == {"id": str(top.id), "parentId": None, "name": "期中", "paperCount": 1}
    assert folders[str(child.id)]["parentId"] == str(top.id)
    assert folders[str(child.id)]["paperCount"] == 1
    assert folders[str(empty.id)]["paperCount"] == 0

    papers = body["papers"]
    assert [p["id"] for p in papers] == [str(top_paper.id), str(child_paper.id), str(root_paper.id)]
    top_summary, child_summary, root_summary = papers
    assert top_summary["folderId"] == str(top.id)
    assert top_summary["title"] == "期中卷"
    assert top_summary["subtitle"] == "副"
    assert top_summary["questionCount"] == 2
    assert top_summary["totalScore"] == 6.5
    assert top_summary["presetKey"] == "zhongkao_math"
    assert top_summary["columns"] == 1
    assert top_summary["subject"] == "物理"
    assert top_summary["stage"] == "middle"
    assert top_summary["assignmentCount"] == 2

    # settings = {}：回落课堂测试，学科 / 学段取默认教学范围。
    assert child_summary["presetKey"] == "classroom_quiz"
    assert child_summary["subtitle"] == ""
    assert child_summary["questionCount"] == 1
    assert child_summary["totalScore"] == 5
    assert child_summary["assignmentCount"] == 0

    assert root_summary["folderId"] is None
    assert root_summary["questionCount"] == 0
    assert root_summary["totalScore"] == 0
    assert root_summary["columns"] == 2
    assert root_summary["stage"] == "high"
    assert {"createdAt", "updatedAt"} <= set(root_summary)


async def test_empty_library(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    response = await client.get("/paper-library", headers=_auth(mint_token))
    assert response.status_code == 200, response.text
    assert response.json() == {"folders": [], "papers": []}
