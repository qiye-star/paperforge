"""教师批改台（docs/plan/13 Task 7）。

§4.1「作业」的 submissions / questions / adopt / publish 与「批改」七个端点。

四条主线：

- **可见范围**（R21）：只有任教班级的教师能看、能改；另一位教师、学校管理员一律 404。
- **评分行语义**（R2/R3）：采纳只置 ``confirmed``、``gradedBy`` 仍是 ``ai``；
  改分写 ``teacher`` 但 ``ai_*`` 原样保留；
  驳回把未确认的自动给分清空；每题都确认 → ``reviewed``，再出现未确认 → 回到 ``ai_graded``。
- **关闭**（R13）：改分 / 采纳 / 驳回 / 评语 409 ``assignment_closed``；发布不受影响。
- **发布**（R3/R8/R15）：只发 ``reviewed``，其余进 ``skipped``；发布时错题入本；学生此刻才看得到分。
"""

from __future__ import annotations

from collections.abc import Iterator
from decimal import Decimal
from typing import Any
from uuid import UUID, uuid4

import pytest
from httpx import AsyncClient
from sqlalchemy import select, update

from jianti_adapters.db.enums import (
    AssignmentStatus,
    ExtractionRunStatus,
    GradedBy,
    MistakeSource,
    SubmissionStatus,
)
from jianti_adapters.db.models.identity import User
from jianti_adapters.db.models.teaching import (
    Assignment,
    GradingRun,
    MistakeBook,
    Submission,
    SubmissionAnswer,
    SubmissionScore,
    TeachingClass,
)
from jianti_api.deps import task_queue
from jianti_api.main import app
from jianti_core.time import now
from jianti_domains.storage_keys import submission_image_key
from tests.api._fake_progress import FakeTaskQueue
from tests.api._review_seed import (
    add_student_submission,
    put_ai_score,
    put_grading_run,
    put_score,
    set_status,
)
from tests.api._student_env import (
    ANSWER_ASSET_KEY,
    MISSING_FILL,
    SINGLE,
    SOLVE,
    Homework,
    SessionFactory,
    auth,
    make_homework,
)
from tests.api.conftest import MintTokenFn, SeededStudent, SeededTeacher

SECOND_TEACHER_SUB = "u-teacher-second-demo"
SCHOOL_ADMIN_SUB = "u-school-admin-demo"


@pytest.fixture
def fake_queue() -> Iterator[FakeTaskQueue]:
    queue = FakeTaskQueue()
    app.dependency_overrides[task_queue] = lambda: queue
    yield queue
    app.dependency_overrides.pop(task_queue, None)


@pytest.fixture
def teacher_token(mint_token: MintTokenFn) -> str:
    return mint_token()


async def _homework(
    session_factory: SessionFactory,
    teacher: SeededTeacher,
    student: SeededStudent,
    klass: TeachingClass,
    *,
    status: SubmissionStatus = SubmissionStatus.AI_GRADED,
    questions: tuple[Any, ...] = (SINGLE, SOLVE),
) -> Homework:
    """两道题：单选 4 分已自动判对 + 解答题 10 分自动给了 6 分（置信度 0.65、未确认）。

    提交处于 ``status``。
    """
    hw = await make_homework(session_factory, teacher, student, klass, questions=questions)
    tenant_id = teacher.home_tenant.id
    if SINGLE in questions:
        await put_score(
            session_factory,
            tenant_id=tenant_id,
            submission_id=hw.submission_id,
            question_id=SINGLE.id,
            score=Decimal("4"),
            graded_by=GradedBy.AUTO,
            confirmed=True,
        )
    if SOLVE in questions:
        await put_ai_score(
            session_factory,
            tenant_id=tenant_id,
            submission_id=hw.submission_id,
            question_id=SOLVE.id,
            ai_score=Decimal("6"),
            confidence=Decimal("0.65"),
        )
    await set_status(session_factory, hw.submission_id, status, total_score=Decimal("10"), submitted_at=now())
    return hw


async def _score_row(
    session_factory: SessionFactory, submission_id: UUID, question_id: UUID
) -> SubmissionScore:
    async with session_factory() as session:
        return (
            await session.execute(
                select(SubmissionScore).where(
                    SubmissionScore.submission_id == submission_id, SubmissionScore.question_id == question_id
                )
            )
        ).scalar_one()


async def _submission(session_factory: SessionFactory, submission_id: UUID) -> Submission:
    async with session_factory() as session:
        return (await session.execute(select(Submission).where(Submission.id == submission_id))).scalar_one()


async def _close(session_factory: SessionFactory, assignment_id: UUID) -> None:
    async with session_factory() as session:
        await session.execute(
            update(Assignment).where(Assignment.id == assignment_id).values(status=AssignmentStatus.CLOSED)
        )
        await session.commit()


# ── getSubmissionForReview ──────────────────────────────────────────────────


async def test_review_view_has_standard_answer_student_answer_photos_and_scores(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    teacher_token: str,
) -> None:
    hw = await _homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    photo_key = submission_image_key(hw.submission_id, SOLVE.id, 1, "jpg")
    async with session_factory() as session:
        session.add(
            SubmissionAnswer(
                tenant_id=seeded_teacher.home_tenant.id,
                submission_id=hw.submission_id,
                question_id=SOLVE.id,
                answer_text="解：x = 3",
                choice_keys=None,
                image_keys=[photo_key],
            )
        )
        session.add(
            SubmissionAnswer(
                tenant_id=seeded_teacher.home_tenant.id,
                submission_id=hw.submission_id,
                question_id=SINGLE.id,
                choice_keys=["B"],
            )
        )
        await session.commit()

    response = await client.get(f"/submissions/{hw.submission_id}", headers=auth(teacher_token))
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["status"] == "ai_graded"
    assert body["student"] == {
        "id": str(seeded_student.student.id),
        "name": "演示学生",
        "studentNo": "S0001",
    }
    assert body["className"] == "七年级一班"
    assert body["totalScore"] == 10
    assert body["grading"] is None
    items = {item["questionId"]: item for item in body["items"]}
    single, solve = items[str(SINGLE.id)], items[str(SOLVE.id)]

    # 教师视图的快照含标准答案、解析，答案图也签了 URL（不剥离）。
    assert single["snapshot"]["answer"] == "B"
    assert single["snapshot"]["analysis"] == SINGLE.analysis
    assert {asset["role"] for asset in single["snapshot"]["assets"]} == {"question", "answer"}
    assert ANSWER_ASSET_KEY not in response.text  # 签成 URL，不给对象 key
    assert solve["snapshot"]["answer"] == SOLVE.answer
    assert single["answer"]["choiceKeys"] == ["B"]
    assert solve["answer"]["text"] == "解：x = 3"
    [image] = solve["answer"]["images"]
    assert image["key"] == photo_key and image["url"]

    assert single["score"] == {
        "score": 4,
        "gradedBy": "auto",
        "confirmed": True,
        "comment": "",
        "aiScore": None,
        "aiComment": None,
        "aiKeyPoints": None,
        "aiConfidence": None,
        "lowConfidence": False,
        "needsReview": False,
    }
    assert solve["score"]["score"] == 6
    assert solve["score"]["gradedBy"] == "ai"
    assert solve["score"]["confirmed"] is False
    assert solve["score"]["aiScore"] == 6
    assert solve["score"]["aiComment"] == "思路正确，计算有误"
    assert solve["score"]["aiKeyPoints"] == [
        {"point": "列出方程", "earned": True},
        {"point": "解出结果", "earned": False},
    ]
    assert solve["score"]["aiConfidence"] == 0.65
    assert solve["score"]["lowConfidence"] is True  # 0.65 < 0.7
    assert solve["score"]["needsReview"] is True


async def test_low_confidence_boundary_is_strict(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    teacher_token: str,
) -> None:
    hw = await make_homework(
        session_factory, seeded_teacher, seeded_student, seeded_class, questions=(SOLVE,)
    )
    await put_ai_score(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        submission_id=hw.submission_id,
        question_id=SOLVE.id,
        ai_score=Decimal("6"),
        confidence=Decimal("0.7"),
    )
    body = (await client.get(f"/submissions/{hw.submission_id}", headers=auth(teacher_token))).json()
    assert body["items"][0]["score"]["lowConfidence"] is False  # 0.7 不算低


async def test_question_without_score_row_reads_as_null(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    teacher_token: str,
) -> None:
    """T5：待自动给分的题交卷时不建评分行——缺行即 ``score = null``、未确认、需要复核。"""
    hw = await make_homework(
        session_factory, seeded_teacher, seeded_student, seeded_class, questions=(SOLVE,)
    )
    await set_status(session_factory, hw.submission_id, SubmissionStatus.AI_GRADING)
    await put_grading_run(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        submission_id=hw.submission_id,
        status=ExtractionRunStatus.QUEUED,
        attempt=0,
        error=None,
        error_code=None,
    )
    body = (await client.get(f"/submissions/{hw.submission_id}", headers=auth(teacher_token))).json()
    score = body["items"][0]["score"]
    assert score["score"] is None and score["gradedBy"] is None
    assert score["confirmed"] is False and score["needsReview"] is True
    assert body["grading"] == {"status": "queued", "error": None, "errorCode": None}


async def test_review_view_hidden_from_other_teacher_school_admin_and_student(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    seeded_second_teacher: User,
    seeded_school_admin: User,
    mint_token: MintTokenFn,
) -> None:
    hw = await _homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    for token in (
        mint_token(sub=SECOND_TEACHER_SUB),
        mint_token(sub=SCHOOL_ADMIN_SUB),
        seeded_student.token,
    ):
        for method, path, payload in (
            ("GET", f"/submissions/{hw.submission_id}", None),
            ("PUT", f"/submissions/{hw.submission_id}/scores/{SOLVE.id}", {"score": 7}),
            ("POST", f"/submissions/{hw.submission_id}/adopt-all", None),
            ("GET", f"/assignments/{hw.assignment_id}/submissions", None),
            ("GET", f"/assignments/{hw.assignment_id}/questions/{SOLVE.id}/answers", None),
            ("POST", f"/assignments/{hw.assignment_id}/publish", {}),
        ):
            response = await client.request(method, path, json=payload, headers=auth(token))
            assert response.status_code == 404, (method, path, response.text)
    row = await _score_row(session_factory, hw.submission_id, SOLVE.id)
    assert row.confirmed_at is None and row.graded_by is GradedBy.AI


async def test_every_grading_write_is_404_outside_taught_classes(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    seeded_second_teacher: User,
    seeded_school_admin: User,
    mint_token: MintTokenFn,
    fake_queue: FakeTaskQueue,
) -> None:
    """八个批改写端点对非任教教师 / 学校管理员 / 学生一律 404，且库里什么都没变
    （终审 A 建议，T7 的 404 矩阵）。
    学校管理员对报表仍然 200（R21：本校统计 ◐）。
    """
    hw = await _homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    run_id = await put_grading_run(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        submission_id=hw.submission_id,
        status=ExtractionRunStatus.FAILED,
    )
    sid, aid = hw.submission_id, hw.assignment_id
    writes: tuple[tuple[str, str, dict[str, Any] | None], ...] = (
        ("PUT", f"/submissions/{sid}/scores/{SOLVE.id}", {"score": 7}),
        ("POST", f"/submissions/{sid}/scores/{SOLVE.id}/adopt", None),
        ("POST", f"/submissions/{sid}/adopt-all", None),
        ("POST", f"/submissions/{sid}/reject-ai", None),
        ("PATCH", f"/submissions/{sid}", {"teacherComment": "越权评语"}),
        ("POST", f"/submissions/{sid}/grading/retry", None),
        ("POST", f"/assignments/{aid}/publish", {}),
        ("POST", f"/assignments/{aid}/questions/{SOLVE.id}/adopt", None),
    )
    admin_token = mint_token(sub=SCHOOL_ADMIN_SUB)
    for token in (mint_token(sub=SECOND_TEACHER_SUB), admin_token, seeded_student.token):
        for method, path, payload in writes:
            response = await client.request(method, path, json=payload, headers=auth(token))
            assert response.status_code == 404, (method, path, response.text)

    row = await _score_row(session_factory, sid, SOLVE.id)
    assert (
        row.confirmed_at is None and row.graded_by is GradedBy.AI and Decimal(str(row.score)) == Decimal("6")
    )
    submission = await _submission(session_factory, sid)
    assert submission.status is SubmissionStatus.AI_GRADED
    assert submission.teacher_comment == ""
    async with session_factory() as session:
        run = (await session.execute(select(GradingRun).where(GradingRun.id == run_id))).scalar_one()
    assert run.status is ExtractionRunStatus.FAILED
    assert fake_queue.grading_calls == []

    report = await client.get(f"/assignments/{aid}/report", headers=auth(admin_token))
    assert report.status_code == 200, report.text


async def test_unknown_submission_404(
    client: AsyncClient, seeded_teacher: SeededTeacher, teacher_token: str
) -> None:
    response = await client.get(f"/submissions/{uuid4()}", headers=auth(teacher_token))
    assert response.status_code == 404


# ── 采纳 / 改分 / 驳回 ──────────────────────────────────────────────────────


async def test_adopt_confirms_and_keeps_graded_by_ai(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    teacher_token: str,
) -> None:
    hw = await _homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    response = await client.post(
        f"/submissions/{hw.submission_id}/scores/{SOLVE.id}/adopt", headers=auth(teacher_token)
    )
    assert response.status_code == 200, response.text
    assert response.json()["confirmed"] is True
    assert response.json()["gradedBy"] == "ai"
    assert response.json()["score"] == 6
    row = await _score_row(session_factory, hw.submission_id, SOLVE.id)
    assert row.confirmed_at is not None and row.graded_by is GradedBy.AI
    # 两题都确认了 → reviewed（R3）。
    submission = await _submission(session_factory, hw.submission_id)
    assert submission.status is SubmissionStatus.REVIEWED
    assert submission.graded_at is not None


async def test_adopt_without_ai_score_is_422(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    teacher_token: str,
) -> None:
    hw = await _homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    # 单选是客观题判分，没有自动给分；解答题之外的一道不在作业里的题 404。
    response = await client.post(
        f"/submissions/{hw.submission_id}/scores/{SINGLE.id}/adopt", headers=auth(teacher_token)
    )
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"
    response = await client.post(
        f"/submissions/{hw.submission_id}/scores/{uuid4()}/adopt", headers=auth(teacher_token)
    )
    assert response.status_code == 404


async def test_set_score_marks_teacher_and_keeps_ai_fields(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    teacher_token: str,
) -> None:
    hw = await _homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    response = await client.put(
        f"/submissions/{hw.submission_id}/scores/{SOLVE.id}",
        json={"score": 7, "comment": "第二步写得清楚"},
        headers=auth(teacher_token),
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["score"] == 7 and body["gradedBy"] == "teacher" and body["confirmed"] is True
    assert body["comment"] == "第二步写得清楚"
    assert body["aiScore"] == 6 and body["aiComment"] == "思路正确，计算有误"
    row = await _score_row(session_factory, hw.submission_id, SOLVE.id)
    assert Decimal(row.score) == Decimal("7") and row.graded_by is GradedBy.TEACHER
    assert Decimal(row.ai_score) == Decimal("6")
    assert row.ai_comment == "思路正确，计算有误"
    assert row.ai_key_points is not None and Decimal(row.ai_confidence) == Decimal("0.65")
    submission = await _submission(session_factory, hw.submission_id)
    assert Decimal(submission.total_score) == Decimal("11")  # 4 + 7
    assert submission.status is SubmissionStatus.REVIEWED

    # 半分步长可以；不给 comment 就保留原评语。
    response = await client.put(
        f"/submissions/{hw.submission_id}/scores/{SOLVE.id}", json={"score": 7.5}, headers=auth(teacher_token)
    )
    assert response.status_code == 200, response.text
    assert response.json()["score"] == 7.5 and response.json()["comment"] == "第二步写得清楚"


async def test_same_score_with_comment_keeps_ai_graded_by_and_confirms(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    teacher_token: str,
) -> None:
    """13 追加需求（选择分数 + 评语）：老师只是给自动给分补一句评语、分数没动——不能记成「老师改分」，
    否则「自动给分准确率」的统计会把这次当成被推翻。等同于「采纳 + 写评语」。"""
    hw = await _homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    response = await client.put(
        f"/submissions/{hw.submission_id}/scores/{SOLVE.id}",
        json={"score": 6, "comment": "过程写全了"},
        headers=auth(teacher_token),
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["score"] == 6 and body["gradedBy"] == "ai" and body["confirmed"] is True
    assert body["comment"] == "过程写全了"
    row = await _score_row(session_factory, hw.submission_id, SOLVE.id)
    assert row.graded_by is GradedBy.AI and row.confirmed_at is not None


async def test_same_score_with_comment_keeps_auto_graded_by(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    teacher_token: str,
) -> None:
    hw = await _homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    response = await client.put(
        f"/submissions/{hw.submission_id}/scores/{SINGLE.id}",
        json={"score": 4, "comment": "很好"},
        headers=auth(teacher_token),
    )
    assert response.status_code == 200, response.text
    assert response.json()["gradedBy"] == "auto" and response.json()["comment"] == "很好"


async def test_changing_an_auto_score_still_marks_teacher(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    teacher_token: str,
) -> None:
    hw = await _homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    response = await client.put(
        f"/submissions/{hw.submission_id}/scores/{SINGLE.id}", json={"score": 2}, headers=auth(teacher_token)
    )
    assert response.status_code == 200, response.text
    assert response.json()["gradedBy"] == "teacher" and response.json()["score"] == 2


@pytest.mark.parametrize("bad", [12.5, -1, 7.3])
async def test_set_score_rejects_out_of_range_and_off_step(
    bad: float,
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    teacher_token: str,
) -> None:
    hw = await _homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    response = await client.put(
        f"/submissions/{hw.submission_id}/scores/{SOLVE.id}", json={"score": bad}, headers=auth(teacher_token)
    )
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"
    row = await _score_row(session_factory, hw.submission_id, SOLVE.id)
    assert Decimal(row.score) == Decimal("6") and row.graded_by is GradedBy.AI


async def test_set_score_comment_limit(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    teacher_token: str,
) -> None:
    hw = await _homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    response = await client.put(
        f"/submissions/{hw.submission_id}/scores/{SOLVE.id}",
        json={"score": 7, "comment": "评" * 1001},
        headers=auth(teacher_token),
    )
    assert response.status_code == 422


async def test_reviewed_goes_back_to_ai_graded_when_a_score_is_unconfirmed(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    teacher_token: str,
) -> None:
    """R3：每题都确认 → reviewed；再驳回（出现未确认 / 空分）→ 回到 ai_graded。"""
    hw = await _homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    response = await client.post(f"/submissions/{hw.submission_id}/adopt-all", headers=auth(teacher_token))
    assert response.status_code == 200, response.text
    assert response.json() == {"adopted": 1}
    assert (await _submission(session_factory, hw.submission_id)).status is SubmissionStatus.REVIEWED

    # 直接写库模拟「又冒出一道未确认的自动给分」（比如另一个标签页的旧视图），再驳回它。
    async with session_factory() as session:
        await session.execute(
            update(SubmissionScore)
            .where(SubmissionScore.submission_id == hw.submission_id, SubmissionScore.question_id == SOLVE.id)
            .values(confirmed_at=None)
        )
        await session.commit()
    response = await client.post(f"/submissions/{hw.submission_id}/reject-ai", headers=auth(teacher_token))
    assert response.status_code == 200, response.text
    assert response.json() == {"rejected": 1}
    submission = await _submission(session_factory, hw.submission_id)
    assert submission.status is SubmissionStatus.AI_GRADED
    assert Decimal(submission.total_score) == Decimal("4")


async def test_reject_clears_unconfirmed_ai_scores_and_keeps_ai_fields(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    teacher_token: str,
) -> None:
    hw = await _homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    response = await client.post(f"/submissions/{hw.submission_id}/reject-ai", headers=auth(teacher_token))
    assert response.status_code == 200, response.text
    assert response.json() == {"rejected": 1}
    solve = await _score_row(session_factory, hw.submission_id, SOLVE.id)
    assert solve.score is None and solve.confirmed_at is None and solve.graded_by is GradedBy.AI
    assert Decimal(solve.ai_score) == Decimal("6") and solve.ai_comment == "思路正确，计算有误"
    single = await _score_row(session_factory, hw.submission_id, SINGLE.id)
    assert Decimal(single.score) == Decimal("4")  # 客观题不受影响

    # 驳回之后仍能单题采纳（把原始分请回来）。
    response = await client.post(
        f"/submissions/{hw.submission_id}/scores/{SOLVE.id}/adopt", headers=auth(teacher_token)
    )
    assert response.status_code == 200, response.text
    assert response.json()["score"] == 6 and response.json()["confirmed"] is True


async def test_update_comment_limit_and_view(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    teacher_token: str,
) -> None:
    hw = await _homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    ok = "好" * 1000
    response = await client.patch(
        f"/submissions/{hw.submission_id}", json={"teacherComment": ok}, headers=auth(teacher_token)
    )
    assert response.status_code == 200, response.text
    assert response.json()["teacherComment"] == ok
    assert (await _submission(session_factory, hw.submission_id)).teacher_comment == ok
    response = await client.patch(
        f"/submissions/{hw.submission_id}", json={"teacherComment": ok + "好"}, headers=auth(teacher_token)
    )
    assert response.status_code == 422


async def test_closed_assignment_blocks_teacher_writes_but_not_publish(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    teacher_token: str,
) -> None:
    hw = await _homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    await _close(session_factory, hw.assignment_id)
    for method, path, payload in (
        ("PUT", f"/submissions/{hw.submission_id}/scores/{SOLVE.id}", {"score": 7}),
        ("POST", f"/submissions/{hw.submission_id}/scores/{SOLVE.id}/adopt", None),
        ("POST", f"/submissions/{hw.submission_id}/adopt-all", None),
        ("POST", f"/submissions/{hw.submission_id}/reject-ai", None),
        ("PATCH", f"/submissions/{hw.submission_id}", {"teacherComment": "好"}),
        ("POST", f"/assignments/{hw.assignment_id}/questions/{SOLVE.id}/adopt", None),
    ):
        response = await client.request(method, path, json=payload, headers=auth(teacher_token))
        assert response.status_code == 409, (method, path, response.text)
        assert response.json()["code"] == "assignment_closed"
    row = await _score_row(session_factory, hw.submission_id, SOLVE.id)
    assert row.confirmed_at is None and Decimal(row.score) == Decimal("6")

    # 关闭后仍可发布（发布不改分）。关闭前已复核完：解答题的自动给分已确认（发布前会先按 R3 重算，
    # 所以这里要造一份真正每题都确认了的 reviewed，而不是只改状态）。
    async with session_factory() as session:
        await session.execute(
            update(SubmissionScore)
            .where(SubmissionScore.submission_id == hw.submission_id, SubmissionScore.question_id == SOLVE.id)
            .values(confirmed_at=now())
        )
        await session.commit()
    await set_status(session_factory, hw.submission_id, SubmissionStatus.REVIEWED)
    response = await client.post(
        f"/assignments/{hw.assignment_id}/publish", json={}, headers=auth(teacher_token)
    )
    assert response.status_code == 200, response.text
    assert response.json() == {"published": 1, "skipped": []}


# ── 按题目视图 ──────────────────────────────────────────────────────────────


async def test_question_view_lists_all_taught_students_and_adopt_only_ai_rows(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    teacher_token: str,
) -> None:
    tenant_id = seeded_teacher.home_tenant.id
    hw = await _homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    # 第二名：解答题教师已经改过分（teacher，已确认）——一键采纳不能碰它。
    b = await add_student_submission(
        session_factory,
        hw,
        seeded_class,
        student_no="S0100",
        name="乙同学",
        status=SubmissionStatus.AI_GRADED,
    )
    await put_score(
        session_factory,
        tenant_id=tenant_id,
        submission_id=b.submission_id,
        question_id=SOLVE.id,
        score=Decimal("9"),
        graded_by=GradedBy.TEACHER,
        confirmed=True,
        ai_score=Decimal("5"),
    )
    # 第三名：还没交，解答题没有评分行。
    c = await add_student_submission(session_factory, hw, seeded_class, student_no="S0101", name="丙同学")
    # 第四名：解答题的自动给分出了评语但没有分（无标准答案那种）——没有 ai_score，不采纳。
    d = await add_student_submission(
        session_factory,
        hw,
        seeded_class,
        student_no="S0102",
        name="丁同学",
        status=SubmissionStatus.AI_GRADED,
    )
    await put_score(
        session_factory,
        tenant_id=tenant_id,
        submission_id=d.submission_id,
        question_id=SOLVE.id,
        score=None,
        graded_by=GradedBy.AI,
        confirmed=False,
        ai_comment="要点齐全",
    )

    response = await client.get(
        f"/assignments/{hw.assignment_id}/questions/{SOLVE.id}/answers", headers=auth(teacher_token)
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["item"]["questionId"] == str(SOLVE.id)
    assert body["item"]["snapshot"]["answer"] == SOLVE.answer
    by_submission = {row["submissionId"]: row for row in body["answers"]}
    assert set(by_submission) == {
        str(hw.submission_id),
        str(b.submission_id),
        str(c.submission_id),
        str(d.submission_id),
    }
    assert by_submission[str(hw.submission_id)]["score"]["score"] == 6
    assert by_submission[str(hw.submission_id)]["student"]["name"] == "演示学生"
    assert by_submission[str(c.submission_id)]["score"]["score"] is None
    assert by_submission[str(c.submission_id)]["status"] == "assigned"
    assert by_submission[str(c.submission_id)]["answer"]["answeredAt"] is None

    response = await client.post(
        f"/assignments/{hw.assignment_id}/questions/{SOLVE.id}/adopt", headers=auth(teacher_token)
    )
    assert response.status_code == 200, response.text
    assert response.json() == {"adopted": 1}
    assert (await _score_row(session_factory, hw.submission_id, SOLVE.id)).confirmed_at is not None
    teacher_row = await _score_row(session_factory, b.submission_id, SOLVE.id)
    assert Decimal(teacher_row.score) == Decimal("9") and teacher_row.graded_by is GradedBy.TEACHER
    no_score = await _score_row(session_factory, d.submission_id, SOLVE.id)
    assert no_score.score is None and no_score.confirmed_at is None
    assert (await _submission(session_factory, hw.submission_id)).status is SubmissionStatus.REVIEWED

    missing = await client.get(
        f"/assignments/{hw.assignment_id}/questions/{uuid4()}/answers", headers=auth(teacher_token)
    )
    assert missing.status_code == 404


# ── 提交列表 ────────────────────────────────────────────────────────────────


async def test_list_assignment_submissions_rows(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    teacher_token: str,
) -> None:
    hw = await _homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    await put_grading_run(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        submission_id=hw.submission_id,
        status=ExtractionRunStatus.FAILED,
    )
    other = await add_student_submission(session_factory, hw, seeded_class, student_no="S0100", name="乙同学")

    response = await client.get(f"/assignments/{hw.assignment_id}/submissions", headers=auth(teacher_token))
    assert response.status_code == 200, response.text
    rows = {row["id"]: row for row in response.json()}
    mine = rows[str(hw.submission_id)]
    assert mine["student"] == {"id": str(seeded_student.student.id), "name": "演示学生", "studentNo": "S0001"}
    assert mine["classId"] == str(seeded_class.id) and mine["className"] == "七年级一班"
    assert mine["status"] == "ai_graded" and mine["totalScore"] == 10
    assert mine["submittedAt"] is not None
    assert mine["pendingCount"] == 1  # 解答题还没确认
    assert mine["lowConfidenceCount"] == 1  # 0.65
    assert mine["gradingFailed"] is True
    blank = rows[str(other.submission_id)]
    assert blank["status"] == "assigned" and blank["pendingCount"] == 2
    assert blank["gradingFailed"] is False and blank["totalScore"] is None
    # 学号升序。
    assert [row["id"] for row in response.json()] == [str(hw.submission_id), str(other.submission_id)]

    filtered = await client.get(
        f"/assignments/{hw.assignment_id}/submissions",
        params={"classId": str(seeded_class.id)},
        headers=auth(teacher_token),
    )
    assert len(filtered.json()) == 2
    not_taught = await client.get(
        f"/assignments/{hw.assignment_id}/submissions",
        params={"classId": str(uuid4())},
        headers=auth(teacher_token),
    )
    assert not_taught.status_code == 404


# ── 发布 ────────────────────────────────────────────────────────────────────


async def test_publish_only_reviewed_and_writes_mistakes(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    teacher_token: str,
) -> None:
    tenant_id = seeded_teacher.home_tenant.id
    hw = await _homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    # 1 份 reviewed：单选 4/4（对），解答题 5/10（得分率 0.5 < 0.6，入错题本）。
    await client.put(
        f"/submissions/{hw.submission_id}/scores/{SOLVE.id}", json={"score": 5}, headers=auth(teacher_token)
    )
    assert (await _submission(session_factory, hw.submission_id)).status is SubmissionStatus.REVIEWED
    graded = await add_student_submission(
        session_factory,
        hw,
        seeded_class,
        student_no="S0100",
        name="乙同学",
        status=SubmissionStatus.AI_GRADED,
    )
    grading = await add_student_submission(
        session_factory,
        hw,
        seeded_class,
        student_no="S0101",
        name="丙同学",
        status=SubmissionStatus.AI_GRADING,
    )

    response = await client.post(
        f"/assignments/{hw.assignment_id}/publish",
        json={
            "submissionIds": [str(hw.submission_id), str(graded.submission_id), str(grading.submission_id)]
        },
        headers=auth(teacher_token),
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["published"] == 1
    assert sorted(body["skipped"], key=lambda row: row["submissionId"]) == sorted(
        [
            {"submissionId": str(graded.submission_id), "reason": "not_reviewed"},
            {"submissionId": str(grading.submission_id), "reason": "not_reviewed"},
        ],
        key=lambda row: row["submissionId"],
    )
    published = await _submission(session_factory, hw.submission_id)
    assert published.status is SubmissionStatus.PUBLISHED and published.published_at is not None
    assert (await _submission(session_factory, graded.submission_id)).status is SubmissionStatus.AI_GRADED

    async with session_factory() as session:
        mistakes = list(
            (
                await session.execute(
                    select(MistakeBook).where(MistakeBook.student_id == seeded_student.student.id)
                )
            ).scalars()
        )
    assert [row.question_id for row in mistakes] == [SOLVE.id]
    assert mistakes[0].source is MistakeSource.ASSIGNMENT
    assert mistakes[0].source_id == hw.assignment_id
    assert mistakes[0].tenant_id == tenant_id

    # 缺省 = 任教班级里还没发布的全部提交：只剩两份未复核的，全部跳过；已发布的不重复出现。
    response = await client.post(
        f"/assignments/{hw.assignment_id}/publish", json={}, headers=auth(teacher_token)
    )
    assert response.status_code == 200, response.text
    assert response.json()["published"] == 0
    assert {row["submissionId"] for row in response.json()["skipped"]} == {
        str(graded.submission_id),
        str(grading.submission_id),
    }


async def test_all_objective_submission_is_published_in_bulk(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    teacher_token: str,
    fake_queue: FakeTaskQueue,
) -> None:
    """终审 B-I1：全客观题的班级小测不需要逐份「空写」一次就能批量发布。

    - 学生交卷：每题 auto 判分已确认 → 当场 reviewed；
    - 修复前落库的旧数据（全确认却停在 ai_graded）：``publishAssignment`` 先重算再判，照样发布；
    - 有题还在自动给分（ai_grading）的提交仍然跳过。
    """
    hw = await make_homework(
        session_factory, seeded_teacher, seeded_student, seeded_class, questions=(SINGLE,)
    )
    response = await client.put(
        f"/student/submissions/{hw.submission_id}/answers",
        json={"answers": [{"questionId": str(SINGLE.id), "choiceKeys": ["A"]}]},
        headers=auth(seeded_student.token),
    )
    assert response.status_code == 200, response.text
    response = await client.post(
        f"/student/submissions/{hw.submission_id}/submit", headers=auth(seeded_student.token)
    )
    assert response.status_code == 200, response.text
    assert (await _submission(session_factory, hw.submission_id)).status is SubmissionStatus.REVIEWED

    legacy = await add_student_submission(
        session_factory,
        hw,
        seeded_class,
        student_no="S0200",
        name="旧数据同学",
        status=SubmissionStatus.AI_GRADED,
    )
    await put_score(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        submission_id=legacy.submission_id,
        question_id=SINGLE.id,
        score=Decimal("4"),
        graded_by=GradedBy.AUTO,
        confirmed=True,
    )
    grading = await add_student_submission(
        session_factory,
        hw,
        seeded_class,
        student_no="S0201",
        name="批改中同学",
        status=SubmissionStatus.AI_GRADING,
    )

    response = await client.post(
        f"/assignments/{hw.assignment_id}/publish", json={}, headers=auth(teacher_token)
    )
    assert response.status_code == 200, response.text
    assert response.json() == {
        "published": 2,
        "skipped": [{"submissionId": str(grading.submission_id), "reason": "not_reviewed"}],
    }
    assert (await _submission(session_factory, hw.submission_id)).status is SubmissionStatus.PUBLISHED
    legacy_row = await _submission(session_factory, legacy.submission_id)
    assert legacy_row.status is SubmissionStatus.PUBLISHED
    assert Decimal(str(legacy_row.total_score)) == Decimal("4")
    assert (await _submission(session_factory, grading.submission_id)).status is SubmissionStatus.AI_GRADING


async def test_publish_rejects_foreign_submission_ids(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    teacher_token: str,
) -> None:
    hw = await _homework(
        session_factory, seeded_teacher, seeded_student, seeded_class, status=SubmissionStatus.REVIEWED
    )
    response = await client.post(
        f"/assignments/{hw.assignment_id}/publish",
        json={"submissionIds": [str(hw.submission_id), str(uuid4())]},
        headers=auth(teacher_token),
    )
    assert response.status_code == 404
    assert (await _submission(session_factory, hw.submission_id)).status is SubmissionStatus.REVIEWED


async def test_paper_homework_scored_by_teacher_can_be_published(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    teacher_token: str,
) -> None:
    """R3 纸质作业：没交的提交教师逐题打满 → reviewed → 可发布；缺行的题 upsert 出评分行。"""
    hw = await make_homework(
        session_factory, seeded_teacher, seeded_student, seeded_class, questions=(SINGLE, SOLVE)
    )
    response = await client.put(
        f"/submissions/{hw.submission_id}/scores/{SINGLE.id}", json={"score": 4}, headers=auth(teacher_token)
    )
    assert response.status_code == 200, response.text
    assert (await _submission(session_factory, hw.submission_id)).status is SubmissionStatus.ASSIGNED
    await client.put(
        f"/submissions/{hw.submission_id}/scores/{SOLVE.id}", json={"score": 8.5}, headers=auth(teacher_token)
    )
    submission = await _submission(session_factory, hw.submission_id)
    assert submission.status is SubmissionStatus.REVIEWED
    assert Decimal(submission.total_score) == Decimal("12.5")

    response = await client.post(
        f"/assignments/{hw.assignment_id}/publish", json={}, headers=auth(teacher_token)
    )
    assert response.json() == {"published": 1, "skipped": []}


async def test_student_sees_result_only_after_publish(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    teacher_token: str,
) -> None:
    hw = await _homework(
        session_factory,
        seeded_teacher,
        seeded_student,
        seeded_class,
        questions=(SINGLE, SOLVE, MISSING_FILL),
    )
    await put_score(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        submission_id=hw.submission_id,
        question_id=MISSING_FILL.id,
        score=None,
        graded_by=GradedBy.AI,
        confirmed=False,
        ai_comment="无标准答案",
    )
    await client.put(
        f"/submissions/{hw.submission_id}/scores/{SOLVE.id}",
        json={"score": 7, "comment": "第二步推导漂亮"},
        headers=auth(teacher_token),
    )
    await client.put(
        f"/submissions/{hw.submission_id}/scores/{MISSING_FILL.id}",
        json={"score": 1.5},
        headers=auth(teacher_token),
    )
    await client.patch(
        f"/submissions/{hw.submission_id}", json={"teacherComment": "整体不错"}, headers=auth(teacher_token)
    )
    assert (await _submission(session_factory, hw.submission_id)).status is SubmissionStatus.REVIEWED

    before = await client.get(
        f"/student/submissions/{hw.submission_id}/result", headers=auth(seeded_student.token)
    )
    assert before.status_code == 404
    for secret in ("第二步推导漂亮", "整体不错", "12.5", SOLVE.analysis):
        assert secret not in before.text

    response = await client.post(
        f"/assignments/{hw.assignment_id}/publish", json={}, headers=auth(teacher_token)
    )
    assert response.json()["published"] == 1

    after = await client.get(
        f"/student/submissions/{hw.submission_id}/result", headers=auth(seeded_student.token)
    )
    assert after.status_code == 200, after.text
    body = after.json()
    assert body["totalScore"] == 12.5  # 4 + 7 + 1.5
    assert body["teacherComment"] == "整体不错"
    items = {item["questionId"]: item for item in body["items"]}
    assert items[str(SOLVE.id)]["score"] == 7
    assert items[str(SOLVE.id)]["comment"] == "第二步推导漂亮"
    assert items[str(SOLVE.id)]["question"]["answer"] == SOLVE.answer
    assert items[str(SOLVE.id)]["question"]["analysis"] == SOLVE.analysis
    assert items[str(MISSING_FILL.id)]["question"]["answer"] is None


# ── 重新自动给分 ────────────────────────────────────────────────────────────


async def test_retry_failed_grading_requeues_and_signals(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    teacher_token: str,
    fake_queue: FakeTaskQueue,
) -> None:
    hw = await _homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    run_id = await put_grading_run(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        submission_id=hw.submission_id,
        status=ExtractionRunStatus.FAILED,
    )
    view = (await client.get(f"/submissions/{hw.submission_id}", headers=auth(teacher_token))).json()
    assert view["grading"] == {
        "status": "failed",
        "error": "模型输出无法解析",
        "errorCode": "grading_output_invalid",
    }

    response = await client.post(
        f"/submissions/{hw.submission_id}/grading/retry", headers=auth(teacher_token)
    )
    assert response.status_code == 202, response.text
    assert response.json() == {"queued": True}
    async with session_factory() as session:
        run = (await session.execute(select(GradingRun).where(GradingRun.id == run_id))).scalar_one()
    assert run.status is ExtractionRunStatus.QUEUED
    assert run.attempt == 0
    assert run.error is None and run.error_code is None
    assert run.next_attempt_at is not None and run.finished_at is None
    assert (await _submission(session_factory, hw.submission_id)).status is SubmissionStatus.AI_GRADING
    assert fake_queue.grading_calls == [(seeded_teacher.home_tenant.id, run_id)]

    again = await client.post(f"/submissions/{hw.submission_id}/grading/retry", headers=auth(teacher_token))
    assert again.status_code == 409
    assert again.json()["code"] == "resource_not_writable"
    assert len(fake_queue.grading_calls) == 1


async def test_retry_without_run_is_409(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    teacher_token: str,
    fake_queue: FakeTaskQueue,
) -> None:
    hw = await _homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    response = await client.post(
        f"/submissions/{hw.submission_id}/grading/retry", headers=auth(teacher_token)
    )
    assert response.status_code == 409
    assert response.json()["code"] == "resource_not_writable"
    assert fake_queue.grading_calls == []
