"""布置作业（docs/plan/13 Task 4，§4.1「作业」前六个端点）：``previewAssignment`` / ``listAssignments`` /
``createAssignment`` / ``getAssignment`` / ``closeAssignment`` / ``reopenAssignment``，外加快照三件套
（``jianti_adapters.teaching.snapshots``）的直接调用。

种子卷（``assign_env``）：两个板块（选择 / 解答），三道题**故意不按板块顺序存**——``paper_items.position``
是 解答题 → 单选 → 填空，卷面题号按板块顺序是 单选 1、填空 2、解答 3（与打印一致）。填空题缺标准答案
（``answer_status = missing``）、卷面 0 分（``max_score`` 取 1）；单选题带标签、题图 + 答案图、一则材料。

班级：``seeded_class``（A，教师任教，内有 ``seeded_student``）、B（教师任教）、C（第二位教师任教）。
A 有 3 名学生、B 有 3 名，其中 ``seeded_student`` 同时在 A、B——一共 5 名不同的学生（R16）。
"""

from __future__ import annotations

from datetime import timedelta
from decimal import Decimal
from typing import Any, NamedTuple
from uuid import UUID, uuid4

import pytest
import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import (
    AssetKind,
    AssetRole,
    AssignmentStatus,
    ClassTeacherRole,
    DocumentStatus,
    QuestionStatus,
    QuestionType,
    SubmissionStatus,
)
from jianti_adapters.db.models.bank import (
    MaterialAsset,
    Question,
    QuestionAsset,
    QuestionMaterial,
    QuestionTag,
    Tag,
)
from jianti_adapters.db.models.ingestion import Document, DocumentSection
from jianti_adapters.db.models.papers import Paper, PaperItem
from jianti_adapters.db.models.teaching import (
    Assignment,
    AssignmentClass,
    AssignmentItem,
    ClassStudent,
    ClassTeacher,
    Student,
    Submission,
    TeachingClass,
)
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_adapters.teaching import assignments_repository
from jianti_adapters.teaching.snapshots import sign_snapshot_assets, strip_snapshot_for_student
from jianti_core.time import now
from jianti_domains.enums import AnswerStatus
from tests.api.conftest import MintTokenFn, SeededStudent, SeededTeacher

SessionFactory = async_sessionmaker[AsyncSession]

_BBOX = {"x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0}

SINGLE_ANSWER = "B"
SINGLE_ANALYSIS = "解析：代入检验只有 B 成立"
ANSWER_TEXT = "x = 2"
ANSWER_ANALYSIS = "解析：移项得 x = 2"
MATERIAL_CONTENT = "阅读下面的材料：某班同学的身高统计如下"

_SETTINGS: dict[str, Any] = {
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
            "acceptedTypes": ["single", "multiple", "fill"],
            "defaultScore": 4,
            "scoreSequence": [],
        },
        {
            "id": "solve",
            "title": "解答题",
            "acceptedTypes": ["answer"],
            "defaultScore": 10,
            "scoreSequence": [],
        },
    ],
}


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def _crop_key(document_id: UUID, question_id: UUID, asset_id: UUID) -> str:
    return f"documents/{document_id}/crops/{question_id}/{asset_id}.jpg"


class AssignEnv(NamedTuple):
    paper_id: UUID
    complete_paper_id: UUID  # 只有单选 + 解答，没有缺答案的题
    empty_paper_id: UUID
    other_paper_id: UUID
    single_id: UUID
    fill_id: UUID
    solve_id: UUID
    question_asset_key: str
    answer_asset_key: str
    material_id: UUID
    material_asset_key: str
    class_a: UUID
    class_b: UUID
    class_c: UUID  # 第二位教师任教
    student_ids: frozenset[UUID]
    shared_student_id: UUID


async def _student(session: AsyncSession, tenant_id: UUID, no: str) -> Student:
    student = Student(tenant_id=tenant_id, student_no=no, name=f"学生{no}")
    session.add(student)
    await session.flush()
    return student


async def _class(session: AsyncSession, tenant_id: UUID, name: str, teacher_id: UUID) -> TeachingClass:
    klass = TeachingClass(tenant_id=tenant_id, name=name, grade="七年级", subject="数学", school_year="2026")
    session.add(klass)
    await session.flush()
    session.add(
        ClassTeacher(tenant_id=tenant_id, class_id=klass.id, user_id=teacher_id, role=ClassTeacherRole.LEAD)
    )
    return klass


@pytest_asyncio.fixture(loop_scope="session")
async def assign_env(
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_second_teacher: Any,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
) -> AssignEnv:
    tenant_id = seeded_teacher.home_tenant.id
    async with session_factory() as session:
        document = Document(
            tenant_id=tenant_id,
            name="布置作业种子卷",
            mime_type="application/pdf",
            page_count=1,
            status=DocumentStatus.COMPLETE,
        )
        session.add(document)
        await session.flush()
        section = DocumentSection(tenant_id=tenant_id, document_id=document.id, ordinal=1, label="第一节")
        session.add(section)
        await session.flush()
        material = QuestionMaterial(
            tenant_id=tenant_id,
            document_id=document.id,
            section_id=section.id,
            ordinal=0,
            content=MATERIAL_CONTENT,
            page_number=1,
            regions=[],
        )
        session.add(material)
        await session.flush()

        single = Question(
            tenant_id=tenant_id,
            document_id=document.id,
            section_id=section.id,
            number="7",
            type=QuestionType.SINGLE,
            stem="据材料判断，下列说法正确的是",
            options=[{"key": "A", "content": "甲"}, {"key": "B", "content": "乙"}],
            answer=SINGLE_ANSWER,
            analysis=SINGLE_ANALYSIS,
            page_number=1,
            bbox=_BBOX,
            status=QuestionStatus.APPROVED,
            material_id=material.id,
            material_order=0,
        )
        fill = Question(
            tenant_id=tenant_id,
            document_id=document.id,
            section_id=section.id,
            number="8",
            type=QuestionType.FILL,
            stem="填空：1 + 1 = ____",
            answer="",
            analysis="",
            answer_status=AnswerStatus.MISSING,
            page_number=1,
            bbox=_BBOX,
            status=QuestionStatus.APPROVED,
        )
        solve = Question(
            tenant_id=tenant_id,
            document_id=document.id,
            section_id=section.id,
            number="9",
            type=QuestionType.ANSWER,
            stem="解方程 2x = 4",
            answer=ANSWER_TEXT,
            analysis=ANSWER_ANALYSIS,
            page_number=1,
            bbox=_BBOX,
            status=QuestionStatus.APPROVED,
        )
        session.add_all([single, fill, solve])
        await session.flush()

        question_asset_id, answer_asset_id, material_asset_id = uuid4(), uuid4(), uuid4()
        question_asset_key = _crop_key(document.id, single.id, question_asset_id)
        answer_asset_key = _crop_key(document.id, single.id, answer_asset_id)
        material_asset_key = f"documents/{document.id}/crops/{material.id}/{material_asset_id}.jpg"
        session.add_all(
            [
                QuestionAsset(
                    id=question_asset_id,
                    tenant_id=tenant_id,
                    question_id=single.id,
                    kind=AssetKind.FIGURE,
                    role=AssetRole.QUESTION,
                    label="题图",
                    crop_key=question_asset_key,
                    native_width=800,
                    native_height=600,
                    bbox=_BBOX,
                    position=0,
                ),
                QuestionAsset(
                    id=answer_asset_id,
                    tenant_id=tenant_id,
                    question_id=single.id,
                    kind=AssetKind.FIGURE,
                    role=AssetRole.ANSWER,
                    label="答案图",
                    crop_key=answer_asset_key,
                    native_width=400,
                    native_height=300,
                    bbox=_BBOX,
                    position=1,
                ),
                MaterialAsset(
                    id=material_asset_id,
                    tenant_id=tenant_id,
                    material_id=material.id,
                    page_number=1,
                    bbox=_BBOX,
                    storage_key=material_asset_key,
                    native_width=1000,
                    native_height=700,
                    position=0,
                ),
            ]
        )
        tags = [Tag(tenant_id=tenant_id, name="方程"), Tag(tenant_id=tenant_id, name="函数")]
        session.add_all(tags)
        await session.flush()
        session.add_all(
            [QuestionTag(tenant_id=tenant_id, question_id=single.id, tag_id=tag.id) for tag in tags]
        )

        paper = Paper(tenant_id=tenant_id, title="第三单元测验", subtitle="", settings=_SETTINGS)
        complete = Paper(tenant_id=tenant_id, title="无缺答案的卷", subtitle="", settings=_SETTINGS)
        empty = Paper(tenant_id=tenant_id, title="空卷", subtitle="", settings=_SETTINGS)
        other = Paper(
            tenant_id=seeded_teacher.other_tenant.id, title="他校的卷", subtitle="", settings=_SETTINGS
        )
        session.add_all([paper, complete, empty, other])
        await session.flush()
        # 故意乱序：position 0 = 解答题（solve 板块），1 = 单选，2 = 填空（choice 板块）。
        for position, (question, section_id, score) in enumerate(
            [(solve, "solve", 10), (single, "choice", 4), (fill, "choice", 0)]
        ):
            session.add(
                PaperItem(
                    tenant_id=tenant_id,
                    paper_id=paper.id,
                    question_id=question.id,
                    position=position,
                    score=score,
                    section_id=section_id,
                )
            )
        for position, (question, section_id, score) in enumerate(
            [(single, "choice", 4), (solve, "solve", 10)]
        ):
            session.add(
                PaperItem(
                    tenant_id=tenant_id,
                    paper_id=complete.id,
                    question_id=question.id,
                    position=position,
                    score=score,
                    section_id=section_id,
                )
            )

        class_b = await _class(session, tenant_id, "七年级二班", seeded_teacher.user.id)
        class_c = await _class(session, tenant_id, "七年级三班", seeded_second_teacher.id)
        a2 = await _student(session, tenant_id, "A002")
        a3 = await _student(session, tenant_id, "A003")
        b2 = await _student(session, tenant_id, "B002")
        b3 = await _student(session, tenant_id, "B003")
        c1 = await _student(session, tenant_id, "C001")
        memberships = [
            (seeded_class.id, a2.id),
            (seeded_class.id, a3.id),
            (class_b.id, seeded_student.student.id),
            (class_b.id, b2.id),
            (class_b.id, b3.id),
            (class_c.id, c1.id),
        ]
        session.add_all(
            [ClassStudent(tenant_id=tenant_id, class_id=cid, student_id=sid) for cid, sid in memberships]
        )
        await session.commit()

        return AssignEnv(
            paper_id=paper.id,
            complete_paper_id=complete.id,
            empty_paper_id=empty.id,
            other_paper_id=other.id,
            single_id=single.id,
            fill_id=fill.id,
            solve_id=solve.id,
            question_asset_key=question_asset_key,
            answer_asset_key=answer_asset_key,
            material_id=material.id,
            material_asset_key=material_asset_key,
            class_a=seeded_class.id,
            class_b=class_b.id,
            class_c=class_c.id,
            student_ids=frozenset({seeded_student.student.id, a2.id, a3.id, b2.id, b3.id}),
            shared_student_id=seeded_student.student.id,
        )


def _create_body(env: AssignEnv, **overrides: Any) -> dict[str, Any]:
    body: dict[str, Any] = {
        "paperId": str(env.complete_paper_id),
        "title": "第三单元作业",
        "classIds": [str(env.class_a)],
        "answerMode": "both",
    }
    body.update(overrides)
    return body


async def _create(client: AsyncClient, token: str, body: dict[str, Any]) -> dict[str, Any]:
    response = await client.post("/assignments", json=body, headers=_auth(token))
    assert response.status_code == 201, response.text
    return response.json()


async def _row_counts(session_factory: SessionFactory) -> tuple[int, int, int, int]:
    async with session_factory() as session:
        counts = []
        for model in (Assignment, AssignmentClass, AssignmentItem, Submission):
            counts.append(int((await session.execute(select(func.count()).select_from(model))).scalar_one()))
        return counts[0], counts[1], counts[2], counts[3]


# ── previewAssignment ────────────────────────────────────────────────────────


async def test_preview_counts_missing_answers_and_subjective(
    client: AsyncClient, assign_env: AssignEnv, mint_token: MintTokenFn
) -> None:
    response = await client.get(
        "/assignments/preview", params={"paperId": str(assign_env.paper_id)}, headers=_auth(mint_token())
    )
    assert response.status_code == 200, response.text
    assert response.json() == {
        "questionCount": 3,
        "totalScore": 15,  # 4 + 1（0 分题取 1）+ 10
        "missingAnswerCount": 1,
        "missingAnswerNumbers": ["2"],  # 卷面题号：按板块顺序，填空是第 2 题
        "subjectiveCount": 1,
    }


async def test_preview_foreign_or_missing_paper_is_404(
    client: AsyncClient, assign_env: AssignEnv, mint_token: MintTokenFn
) -> None:
    for paper_id in (assign_env.other_paper_id, uuid4()):
        response = await client.get(
            "/assignments/preview", params={"paperId": str(paper_id)}, headers=_auth(mint_token())
        )
        assert response.status_code == 404, response.text


async def test_school_admin_and_student_cannot_use_assignment_endpoints(
    client: AsyncClient,
    assign_env: AssignEnv,
    mint_token: MintTokenFn,
    seeded_school_admin: Any,
    seeded_student: SeededStudent,
) -> None:
    for token in (mint_token(sub="u-school-admin-demo"), seeded_student.token):
        preview = await client.get(
            "/assignments/preview", params={"paperId": str(assign_env.paper_id)}, headers=_auth(token)
        )
        assert preview.status_code == 404, preview.text
        created = await client.post("/assignments", json=_create_body(assign_env), headers=_auth(token))
        assert created.status_code == 404, created.text


# ── createAssignment ─────────────────────────────────────────────────────────


async def test_create_builds_one_submission_per_student_under_first_class(
    client: AsyncClient, assign_env: AssignEnv, mint_token: MintTokenFn, session_factory: SessionFactory
) -> None:
    body = _create_body(
        assign_env,
        classIds=[str(assign_env.class_b), str(assign_env.class_a)],
        dueAt="2026-10-08T12:00:00+08:00",
        answerMode="online",
        partialCreditMultiple=True,
    )
    created = await _create(client, mint_token(), body)
    assert created["status"] == "active"
    assert created["answerMode"] == "online"
    assert created["partialCreditMultiple"] is True
    assert created["totalScore"] == 14
    assert len(created["code"]) == 8
    assert created["joinCodeEnabled"] is True
    retry = (created["retryEnabled"], created["retryReveal"], created["retryQuestionMode"])
    assert retry == (True, "after_published", "original")
    assert {klass["id"] for klass in created["classes"]} == {str(assign_env.class_a), str(assign_env.class_b)}
    assert created["counts"] == {
        "assigned": 5,
        "inProgress": 0,
        "grading": 0,
        "toReview": 0,
        "reviewed": 0,
        "published": 0,
    }

    async with session_factory() as session:
        rows = (
            await session.execute(
                select(Submission.student_id, Submission.class_id, Submission.status).where(
                    Submission.assignment_id == UUID(created["id"])
                )
            )
        ).all()
        assignment = (
            await session.execute(select(Assignment).where(Assignment.id == UUID(created["id"])))
        ).scalar_one()
    assert len(rows) == 5
    assert {row.student_id for row in rows} == assign_env.student_ids
    assert all(row.status == SubmissionStatus.ASSIGNED for row in rows)
    shared = next(row for row in rows if row.student_id == assign_env.shared_student_id)
    assert shared.class_id == assign_env.class_b  # classIds[0]
    assert assignment.created_by is not None
    assert assignment.status == AssignmentStatus.ACTIVE


async def test_create_writes_snapshots_with_answers_tags_assets_and_max_scores(
    client: AsyncClient, assign_env: AssignEnv, mint_token: MintTokenFn, session_factory: SessionFactory
) -> None:
    created = await _create(
        client,
        mint_token(),
        _create_body(assign_env, paperId=str(assign_env.paper_id), acknowledgeMissingAnswers=True),
    )
    assert created["totalScore"] == 15

    async with session_factory() as session:
        items = (
            (
                await session.execute(
                    select(AssignmentItem)
                    .where(AssignmentItem.assignment_id == UUID(created["id"]))
                    .order_by(AssignmentItem.position)
                )
            )
            .scalars()
            .all()
        )
        total = (
            await session.execute(select(Assignment.total_score).where(Assignment.id == UUID(created["id"])))
        ).scalar_one()
    assert Decimal(str(total)) == Decimal(15)
    assert [(item.question_id, item.position) for item in items] == [
        (assign_env.single_id, 0),
        (assign_env.fill_id, 1),
        (assign_env.solve_id, 2),
    ]
    assert [Decimal(str(item.max_score)) for item in items] == [Decimal(4), Decimal(1), Decimal(10)]

    single, fill, solve = (item.snapshot for item in items)
    assert single["number"] == "1"
    assert single["type"] == "single"
    assert single["answer"] == SINGLE_ANSWER
    assert single["analysis"] == SINGLE_ANALYSIS
    assert single["answerStatus"] == "present"
    assert single["sectionId"] == "choice"
    assert sorted(single["tags"]) == ["函数", "方程"]
    assert single["options"] == [{"key": "A", "content": "甲"}, {"key": "B", "content": "乙"}]
    assert {(asset["role"], asset["key"]) for asset in single["assets"]} == {
        ("question", assign_env.question_asset_key),
        ("answer", assign_env.answer_asset_key),
    }
    assert single["material"] == {
        "id": str(assign_env.material_id),
        "title": "阅读材料（第 1 题）",
        "content": MATERIAL_CONTENT,
        "assets": [{"key": assign_env.material_asset_key, "width": 1000, "height": 700}],
    }
    assert fill["number"] == "2"
    assert fill["answerStatus"] == "missing"
    assert fill["material"] is None
    assert fill["tags"] == []
    assert solve["number"] == "3"
    assert solve["sectionId"] == "solve"
    assert solve["answer"] == ANSWER_TEXT


async def test_create_with_missing_answers_requires_acknowledgement(
    client: AsyncClient, assign_env: AssignEnv, mint_token: MintTokenFn, session_factory: SessionFactory
) -> None:
    before = await _row_counts(session_factory)
    response = await client.post(
        "/assignments",
        json=_create_body(assign_env, paperId=str(assign_env.paper_id)),
        headers=_auth(mint_token()),
    )
    assert response.status_code == 409, response.text
    assert response.json()["code"] == "assignment_missing_answers"
    assert response.json()["extra"]["missingAnswerCount"] == 1
    assert await _row_counts(session_factory) == before

    acknowledged = await client.post(
        "/assignments",
        json=_create_body(assign_env, paperId=str(assign_env.paper_id), acknowledgeMissingAnswers=True),
        headers=_auth(mint_token()),
    )
    assert acknowledged.status_code == 201, acknowledged.text


async def test_create_from_empty_paper_is_422(
    client: AsyncClient, assign_env: AssignEnv, mint_token: MintTokenFn, session_factory: SessionFactory
) -> None:
    before = await _row_counts(session_factory)
    response = await client.post(
        "/assignments",
        json=_create_body(assign_env, paperId=str(assign_env.empty_paper_id)),
        headers=_auth(mint_token()),
    )
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"
    assert await _row_counts(session_factory) == before


async def test_create_for_foreign_paper_is_404(
    client: AsyncClient, assign_env: AssignEnv, mint_token: MintTokenFn
) -> None:
    response = await client.post(
        "/assignments",
        json=_create_body(assign_env, paperId=str(assign_env.other_paper_id)),
        headers=_auth(mint_token()),
    )
    assert response.status_code == 404, response.text


async def test_create_for_untaught_class_is_404_and_writes_nothing(
    client: AsyncClient, assign_env: AssignEnv, mint_token: MintTokenFn, session_factory: SessionFactory
) -> None:
    before = await _row_counts(session_factory)
    for class_ids in ([assign_env.class_c], [assign_env.class_a, assign_env.class_c], [uuid4()]):
        response = await client.post(
            "/assignments",
            json=_create_body(assign_env, classIds=[str(class_id) for class_id in class_ids]),
            headers=_auth(mint_token()),
        )
        assert response.status_code == 404, response.text
    assert await _row_counts(session_factory) == before


async def test_create_for_archived_class_is_404(
    client: AsyncClient, assign_env: AssignEnv, mint_token: MintTokenFn, session_factory: SessionFactory
) -> None:
    async with session_factory() as session:
        await session.execute(
            update(TeachingClass).where(TeachingClass.id == assign_env.class_b).values(archived=True)
        )
        await session.commit()
    response = await client.post(
        "/assignments",
        json=_create_body(assign_env, classIds=[str(assign_env.class_b)]),
        headers=_auth(mint_token()),
    )
    assert response.status_code == 404, response.text


async def test_create_rejects_bad_class_lists_and_title(
    client: AsyncClient, assign_env: AssignEnv, mint_token: MintTokenFn
) -> None:
    for overrides in (
        {"classIds": [str(uuid4()) for _ in range(21)]},
        {"classIds": []},
        {"title": "   "},
        {"title": "题" * 121},
        {"answerMode": "paper"},
    ):
        response = await client.post(
            "/assignments", json=_create_body(assign_env, **overrides), headers=_auth(mint_token())
        )
        assert response.status_code == 422, (overrides, response.text)


async def test_create_dedupes_class_ids(
    client: AsyncClient, assign_env: AssignEnv, mint_token: MintTokenFn, session_factory: SessionFactory
) -> None:
    created = await _create(
        client,
        mint_token(),
        _create_body(
            assign_env, classIds=[str(assign_env.class_a), str(assign_env.class_a), str(assign_env.class_b)]
        ),
    )
    async with session_factory() as session:
        class_rows = (
            (
                await session.execute(
                    select(AssignmentClass.class_id).where(
                        AssignmentClass.assignment_id == UUID(created["id"])
                    )
                )
            )
            .scalars()
            .all()
        )
    assert sorted(class_rows) == sorted([assign_env.class_a, assign_env.class_b])
    assert created["counts"]["assigned"] == 5


async def test_create_retries_assignment_code_collisions(
    client: AsyncClient,
    assign_env: AssignEnv,
    mint_token: MintTokenFn,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    first = await _create(client, mint_token(), _create_body(assign_env))
    codes = iter([first["code"], first["code"], first["code"], "ZZZZ2345"])
    monkeypatch.setattr(assignments_repository, "generate_assignment_code", lambda: next(codes))

    second = await _create(client, mint_token(), _create_body(assign_env))
    assert second["code"] == "ZZZZ2345"
    assert next(codes, None) is None  # 恰好生成了 4 次


async def test_create_gives_up_after_ten_code_collisions(
    client: AsyncClient,
    assign_env: AssignEnv,
    mint_token: MintTokenFn,
    monkeypatch: pytest.MonkeyPatch,
    session_factory: SessionFactory,
) -> None:
    first = await _create(client, mint_token(), _create_body(assign_env))
    calls: list[int] = []

    def _always_taken() -> str:
        calls.append(1)
        return str(first["code"])

    monkeypatch.setattr(assignments_repository, "generate_assignment_code", _always_taken)
    before = await _row_counts(session_factory)
    response = await client.post("/assignments", json=_create_body(assign_env), headers=_auth(mint_token()))
    assert response.status_code == 503, response.text
    assert response.json()["code"] == "assignment_code_exhausted"
    assert len(calls) == 10
    assert await _row_counts(session_factory) == before


# ── listAssignments ──────────────────────────────────────────────────────────


async def test_list_orders_by_status_then_updated_at_and_folds_counts(
    client: AsyncClient,
    assign_env: AssignEnv,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
) -> None:
    older = await _create(client, mint_token(), _create_body(assign_env, title="较早的作业"))
    newer = await _create(client, mint_token(), _create_body(assign_env, title="较新的作业"))
    draft = await _create(client, mint_token(), _create_body(assign_env, title="草稿作业"))
    closed = await _create(client, mint_token(), _create_body(assign_env, title="已关闭的作业"))
    base = now()
    async with session_factory() as session:
        for assignment, offset, status in (
            (older, 1, AssignmentStatus.ACTIVE),
            (newer, 2, AssignmentStatus.ACTIVE),
            (draft, 3, AssignmentStatus.DRAFT),
            (closed, 4, AssignmentStatus.CLOSED),
        ):
            await session.execute(
                update(Assignment)
                .where(Assignment.id == UUID(assignment["id"]))
                .values(status=status, updated_at=base + timedelta(minutes=offset))
            )
        # 较新的作业：3 名学生分别处于 in_progress / ai_grading / ai_graded（其余仍 assigned）。
        rows = (
            (
                await session.execute(
                    select(Submission.id)
                    .where(Submission.assignment_id == UUID(newer["id"]))
                    .order_by(Submission.id)
                )
            )
            .scalars()
            .all()
        )
        for submission_id, status in zip(
            rows,
            [SubmissionStatus.IN_PROGRESS, SubmissionStatus.AI_GRADING, SubmissionStatus.AI_GRADED],
            strict=False,
        ):
            await session.execute(
                update(Submission).where(Submission.id == submission_id).values(status=status)
            )
        await session.commit()

    response = await client.get("/assignments", headers=_auth(mint_token()))
    assert response.status_code == 200, response.text
    body = response.json()
    assert [item["title"] for item in body["items"]] == [
        "较新的作业",
        "较早的作业",
        "草稿作业",
        "已关闭的作业",
    ]
    assert body["pagination"]["total"] == 4
    assert body["items"][0]["counts"] == {
        "assigned": 0,
        "inProgress": 1,
        "grading": 1,
        "toReview": 1,
        "reviewed": 0,
        "published": 0,
    }

    only_closed = await client.get("/assignments", params={"status": "closed"}, headers=_auth(mint_token()))
    assert [item["title"] for item in only_closed.json()["items"]] == ["已关闭的作业"]

    paged = await client.get("/assignments", params={"page": 2, "pageSize": 3}, headers=_auth(mint_token()))
    assert [item["title"] for item in paged.json()["items"]] == ["已关闭的作业"]


async def test_list_only_shows_taught_classes_and_their_students(
    client: AsyncClient,
    assign_env: AssignEnv,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_second_teacher: Any,
) -> None:
    created = await _create(
        client,
        mint_token(),
        _create_body(assign_env, classIds=[str(assign_env.class_a), str(assign_env.class_b)]),
    )
    second_token = mint_token(sub="u-teacher-second-demo")
    # 第二位教师此时不任教 A、B：看不到这份作业。
    assert (await client.get("/assignments", headers=_auth(second_token))).json()["items"] == []

    # 让他协同任教 B：只看到 B 这个班与 B 下的 2 条提交（共享学生挂在 A 下，不算他的）。
    async with session_factory() as session:
        session.add(
            ClassTeacher(
                tenant_id=seeded_teacher.home_tenant.id,
                class_id=assign_env.class_b,
                user_id=seeded_second_teacher.id,
                role=ClassTeacherRole.ASSISTANT,
            )
        )
        await session.commit()
    items = (await client.get("/assignments", headers=_auth(second_token))).json()["items"]
    assert [item["id"] for item in items] == [created["id"]]
    assert items[0]["classes"] == [{"id": str(assign_env.class_b), "name": "七年级二班"}]
    assert items[0]["counts"]["assigned"] == 2


async def test_list_rejects_sort_parameter(
    client: AsyncClient, assign_env: AssignEnv, mint_token: MintTokenFn
) -> None:
    response = await client.get("/assignments", params={"sort": "title"}, headers=_auth(mint_token()))
    assert response.status_code == 422, response.text


# ── getAssignment / close / reopen ───────────────────────────────────────────


async def test_get_returns_items_with_signed_snapshots(
    client: AsyncClient, assign_env: AssignEnv, mint_token: MintTokenFn
) -> None:
    created = await _create(
        client,
        mint_token(),
        _create_body(assign_env, paperId=str(assign_env.paper_id), acknowledgeMissingAnswers=True),
    )
    response = await client.get(f"/assignments/{created['id']}", headers=_auth(mint_token()))
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["id"] == created["id"]
    assert body["code"] == created["code"]
    assert [item["questionId"] for item in body["items"]] == [
        str(assign_env.single_id),
        str(assign_env.fill_id),
        str(assign_env.solve_id),
    ]
    assert [item["maxScore"] for item in body["items"]] == [4, 1, 10]
    snapshot = body["items"][0]["snapshot"]
    assert snapshot["answer"] == SINGLE_ANSWER
    assert snapshot["analysis"] == SINGLE_ANALYSIS
    assert snapshot["answerStatus"] == "present"
    assert sorted(snapshot["tags"]) == ["函数", "方程"]
    roles = {asset["role"] for asset in snapshot["assets"]}
    assert roles == {"question", "answer"}
    assert all("url" in asset and "key" not in asset for asset in snapshot["assets"])
    assert snapshot["material"]["assets"][0]["url"]
    assert snapshot["material"]["title"] == "阅读材料（第 1 题）"


async def test_get_for_untaught_or_foreign_assignment_is_404(
    client: AsyncClient,
    assign_env: AssignEnv,
    mint_token: MintTokenFn,
) -> None:
    created = await _create(client, mint_token(), _create_body(assign_env))
    second_token = mint_token(sub="u-teacher-second-demo")
    assert (await client.get(f"/assignments/{created['id']}", headers=_auth(second_token))).status_code == 404
    assert (await client.get(f"/assignments/{uuid4()}", headers=_auth(mint_token()))).status_code == 404
    for action in ("close", "reopen"):
        response = await client.post(f"/assignments/{created['id']}/{action}", headers=_auth(second_token))
        assert response.status_code == 404, response.text


async def test_close_then_reopen(client: AsyncClient, assign_env: AssignEnv, mint_token: MintTokenFn) -> None:
    created = await _create(client, mint_token(), _create_body(assign_env))
    closed = await client.post(f"/assignments/{created['id']}/close", headers=_auth(mint_token()))
    assert closed.status_code == 200, closed.text
    assert closed.json()["status"] == "closed"
    again = await client.post(f"/assignments/{created['id']}/close", headers=_auth(mint_token()))
    assert again.json()["status"] == "closed"  # 幂等
    reopened = await client.post(f"/assignments/{created['id']}/reopen", headers=_auth(mint_token()))
    assert reopened.status_code == 200, reopened.text
    assert reopened.json()["status"] == "active"
    detail = await client.get(f"/assignments/{created['id']}", headers=_auth(mint_token()))
    assert detail.json()["status"] == "active"


async def test_deleting_an_assigned_paper_is_409(
    client: AsyncClient, assign_env: AssignEnv, mint_token: MintTokenFn
) -> None:
    """验收清单「外键 RESTRICT」的端到端一条：真的布置过之后，删卷 409 ``paper_assigned``。"""
    await _create(client, mint_token(), _create_body(assign_env))
    response = await client.delete(f"/papers/{assign_env.complete_paper_id}", headers=_auth(mint_token()))
    assert response.status_code == 409, response.text
    assert response.json()["code"] == "paper_assigned"


# ── snapshots：学生视图剥离 + 签名 ──────────────────────────────────────────


async def test_strip_snapshot_for_student_removes_answers_and_answer_images(
    client: AsyncClient,
    assign_env: AssignEnv,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    created = await _create(
        client,
        mint_token(),
        _create_body(assign_env, paperId=str(assign_env.paper_id), acknowledgeMissingAnswers=True),
    )
    async with session_factory() as session:
        snapshot = (
            await session.execute(
                select(AssignmentItem.snapshot).where(
                    AssignmentItem.assignment_id == UUID(created["id"]),
                    AssignmentItem.question_id == assign_env.single_id,
                )
            )
        ).scalar_one()

    stripped = strip_snapshot_for_student(snapshot)
    assert set(stripped) == {"number", "type", "stem", "options", "assets", "material"}
    assert "answer" not in stripped and "analysis" not in stripped and "answerStatus" not in stripped
    assert [asset["role"] for asset in stripped["assets"]] == ["question"]
    assert stripped["material"] == {
        "title": "阅读材料（第 1 题）",
        "content": MATERIAL_CONTENT,
        "assets": [{"key": assign_env.material_asset_key, "width": 1000, "height": 700}],
    }
    text = repr(stripped)
    for secret in (SINGLE_ANALYSIS, assign_env.answer_asset_key):
        assert secret not in text
    assert snapshot["answer"] == SINGLE_ANSWER  # 输入不被修改

    storage = InMemoryStorage()
    signed = await sign_snapshot_assets(
        storage, stripped, expires=300, tenant_id=seeded_teacher.home_tenant.id
    )
    assert [set(asset) for asset in signed["assets"]] == [{"role", "optionKey", "url", "width", "height"}]
    assert "expires=300" in signed["assets"][0]["url"]
    assert set(signed["material"]["assets"][0]) == {"url", "width", "height"}
    assert "key" in stripped["assets"][0]  # 签名也不修改输入

    # 脏数据：不是文档对象的 key、语法不合法的 key——丢掉这张图，不签、不报错。
    dirty = {
        **stripped,
        "assets": [
            *stripped["assets"],
            {"role": "question", "optionKey": None, "key": "not/a/valid key", "width": 1, "height": 1},
        ],
    }
    assert (
        len(
            (
                await sign_snapshot_assets(
                    storage, dirty, expires=300, tenant_id=seeded_teacher.home_tenant.id
                )
            )["assets"]
        )
        == 1
    )


def test_strip_snapshot_for_student_projects_nested_items_to_fixed_keys() -> None:
    """嵌套的选项 / 题图 / 材料 / 材料图也逐项投影到固定键（Task 4 审查遗留）：快照里多出来的字段——
    哪怕是 ``correct: true`` 这种直接泄题的——不会整块拷进学生视图。
    """
    snapshot: dict[str, Any] = {
        "number": "1",
        "type": "single",
        "stem": "题干",
        "options": [
            {"key": "A", "content": "甲", "correct": False},
            {"key": "B", "content": "乙", "correct": True, "explanation": "因为乙对"},
        ],
        "answer": "B",
        "analysis": "解析",
        "answerStatus": "present",
        "tags": ["方程"],
        "sectionId": "choice",
        "assets": [
            {
                "role": "question",
                "optionKey": None,
                "key": "k1",
                "width": 1,
                "height": 2,
                "label": "答案在图里",
            },
            {"role": "answer", "optionKey": None, "key": "k2", "width": 1, "height": 2},
        ],
        "material": {
            "id": str(uuid4()),
            "title": "阅读材料（第 1 题）",
            "content": "材料",
            "answerHint": "B",
            "assets": [{"key": "k3", "width": 3, "height": 4, "role": "answer", "note": "隐藏"}],
        },
    }
    stripped = strip_snapshot_for_student(snapshot)
    assert stripped["options"] == [{"key": "A", "content": "甲"}, {"key": "B", "content": "乙"}]
    assert stripped["assets"] == [
        {"role": "question", "optionKey": None, "key": "k1", "width": 1, "height": 2}
    ]
    assert stripped["material"] == {
        "title": "阅读材料（第 1 题）",
        "content": "材料",
        "assets": [{"key": "k3", "width": 3, "height": 4}],
    }
    text = repr(stripped)
    for secret in ("correct", "explanation", "因为乙对", "答案在图里", "answerHint", "隐藏", "k2"):
        assert secret not in text
