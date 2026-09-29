"""学生作答与交卷（docs/plan/13 Task 5，§4.1「学生」前八个端点里除照片以外的部分）。

``listMyAssignments`` / ``startMySubmission`` / ``getMySubmission`` / ``saveMyAnswers`` /
``submitMySubmission`` / ``getMyResult``。三条主线：

- **隔离**：只看得到自己的提交；别人的提交、教师调学生端一律 404。
- **发布前不泄露**：作答视图的整个响应体里没有答案 / 解析 / 答案图 key；列表在 ``published`` 之前没有分数；
  成绩端点非 ``published`` 一律 404。
- **交卷即判客观题**：一个事务里写 ``submission_scores`` + 建 ``grading_runs``，提交之后才发批改信号。
"""

from __future__ import annotations

from collections.abc import Iterator
from datetime import timedelta
from decimal import Decimal
from typing import Any
from uuid import UUID, uuid4

import pytest
from httpx import AsyncClient
from sqlalchemy import select, update

from jianti_adapters.db.enums import (
    AnswerMode,
    AssignmentStatus,
    ExtractionRunStatus,
    GradedBy,
    MembershipRole,
    MembershipStatus,
    SubmissionStatus,
    UserPool,
    UserStatus,
)
from jianti_adapters.db.models.identity import TenantMember, User
from jianti_adapters.db.models.teaching import (
    Assignment,
    GradingRun,
    Submission,
    SubmissionAnswer,
    SubmissionScore,
    TeachingClass,
)
from jianti_adapters.teaching.submission_service import recompute_submission
from jianti_api.deps import task_queue
from jianti_api.main import app
from jianti_core.time import now
from tests.api._fake_progress import FakeTaskQueue
from tests.api._student_env import (
    FILL,
    MATERIAL_CONTENT,
    MISSING_FILL,
    MULTIPLE,
    QUESTION_ASSET_KEY,
    SECRETS,
    SINGLE,
    SOLVE,
    Q,
    SessionFactory,
    add_to_class,
    auth,
    make_homework,
)
from tests.api.conftest import MintTokenFn, SeededStudent, SeededTeacher


@pytest.fixture
def fake_queue() -> Iterator[FakeTaskQueue]:
    queue = FakeTaskQueue()
    app.dependency_overrides[task_queue] = lambda: queue
    yield queue
    app.dependency_overrides.pop(task_queue, None)


class _BrokenQueue(FakeTaskQueue):
    async def enqueue_grading(self, *, tenant_id: UUID, run_id: UUID) -> bool:
        raise ConnectionError("simulated redis outage")


async def _save(client: AsyncClient, token: str, submission_id: UUID, answers: list[dict[str, Any]]) -> Any:
    return await client.put(
        f"/student/submissions/{submission_id}/answers", json={"answers": answers}, headers=auth(token)
    )


# ── listMyAssignments ───────────────────────────────────────────────────────


async def test_list_contains_only_own_submissions_with_flags(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_second_student: SeededStudent,
    seeded_class: TeachingClass,
) -> None:
    await add_to_class(session_factory, seeded_class, seeded_second_student)
    t0 = now()
    open_hw = await make_homework(
        session_factory,
        seeded_teacher,
        seeded_student,
        seeded_class,
        second_student=seeded_second_student,
        due_at=t0 + timedelta(days=2),
        title="进行中",
    )
    late_hw = await make_homework(
        session_factory,
        seeded_teacher,
        seeded_student,
        seeded_class,
        due_at=t0 - timedelta(hours=1),
        title="已过期",
    )
    closed_hw = await make_homework(
        session_factory,
        seeded_teacher,
        seeded_student,
        seeded_class,
        status=AssignmentStatus.CLOSED,
        title="已关闭",
    )

    response = await client.get("/student/assignments", headers=auth(seeded_student.token))
    assert response.status_code == 200, response.text
    body = response.json()
    assert [row["submissionId"] for row in body] == [
        str(late_hw.submission_id),  # 截止时间升序，没有截止时间的排后
        str(open_hw.submission_id),
        str(closed_hw.submission_id),
    ]
    by_title = {row["title"]: row for row in body}
    assert by_title["进行中"]["pastDue"] is False and by_title["进行中"]["closed"] is False
    assert by_title["已过期"]["pastDue"] is True
    assert by_title["已关闭"]["closed"] is True
    assert by_title["进行中"]["status"] == "assigned"
    assert by_title["进行中"]["maxScore"] == 22

    other = await client.get("/student/assignments", headers=auth(seeded_second_student.token))
    assert [row["submissionId"] for row in other.json()] == [str(open_hw.other_submission_id)]


async def test_list_shows_total_score_only_when_published(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
) -> None:
    hw = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    for status in (
        SubmissionStatus.AI_GRADING,
        SubmissionStatus.AI_GRADED,
        SubmissionStatus.REVIEWED,
    ):
        async with session_factory() as session:
            await session.execute(
                update(Submission)
                .where(Submission.id == hw.submission_id)
                .values(status=status, total_score=Decimal("17.5"))
            )
            await session.commit()
        response = await client.get("/student/assignments", headers=auth(seeded_student.token))
        assert "17.5" not in response.text, status
        assert response.json()[0]["totalScore"] is None
        assert response.json()[0]["status"] == "grading"

    async with session_factory() as session:
        await session.execute(
            update(Submission)
            .where(Submission.id == hw.submission_id)
            .values(status=SubmissionStatus.PUBLISHED)
        )
        await session.commit()
    response = await client.get("/student/assignments", headers=auth(seeded_student.token))
    assert response.json()[0]["totalScore"] == 17.5
    assert response.json()[0]["status"] == "published"


async def test_list_counts_questions_and_own_answered_questions(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_second_student: SeededStudent,
    seeded_class: TeachingClass,
) -> None:
    """进度环：``questionCount`` = 作业题数；``answeredCount`` = 选项非空 / 文字非空白 / 有照片的题数，
    只算自己的。
    """
    await add_to_class(session_factory, seeded_class, seeded_second_student)
    hw = await make_homework(
        session_factory, seeded_teacher, seeded_student, seeded_class, second_student=seeded_second_student
    )
    small = await make_homework(
        session_factory, seeded_teacher, seeded_student, seeded_class, questions=(SINGLE,), title="一道题"
    )

    async def counts(token: str) -> dict[str, tuple[int, int]]:
        response = await client.get("/student/assignments", headers=auth(token))
        assert response.status_code == 200, response.text
        return {row["submissionId"]: (row["questionCount"], row["answeredCount"]) for row in response.json()}

    assert await counts(seeded_student.token) == {
        str(hw.submission_id): (4, 0),
        str(small.submission_id): (1, 0),
    }

    # 选项、文字各一题；只含空白的文字不算（保存时就清成了 NULL）。
    response = await _save(
        client,
        seeded_student.token,
        hw.submission_id,
        [
            {"questionId": str(SINGLE.id), "choiceKeys": ["B"]},
            {"questionId": str(FILL.id), "text": " 3 "},
            {"questionId": str(SOLVE.id), "text": "   "},
        ],
    )
    assert response.status_code == 200, response.text
    # 直接写库：只有照片的一题算已答；空数组 / 只含空白的文字（绕过保存接口的脏数据）不算。
    t0 = now()
    async with session_factory() as session:
        session.add(
            SubmissionAnswer(
                tenant_id=seeded_teacher.home_tenant.id,
                submission_id=hw.submission_id,
                question_id=MULTIPLE.id,
                answer_text=None,
                choice_keys=None,
                image_keys=[f"submissions/{hw.submission_id}/{MULTIPLE.id}/0.jpg"],
                answered_at=t0,
                updated_at=t0,
            )
        )
        session.add(
            SubmissionAnswer(
                tenant_id=seeded_teacher.home_tenant.id,
                submission_id=small.submission_id,
                question_id=SINGLE.id,
                answer_text="  ",
                choice_keys=[],
                image_keys=[],
                answered_at=t0,
                updated_at=t0,
            )
        )
        await session.commit()

    assert await counts(seeded_student.token) == {
        str(hw.submission_id): (4, 3),
        str(small.submission_id): (1, 0),
    }
    # 同一份作业里别人的提交：不受我的作答影响，也看不到我的提交。
    assert await counts(seeded_second_student.token) == {str(hw.other_submission_id): (4, 0)}
    response = await client.get(
        f"/student/submissions/{hw.submission_id}", headers=auth(seeded_second_student.token)
    )
    assert response.status_code == 404


async def test_unlinked_student_gets_empty_list_and_404_for_single(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    mint_token: MintTokenFn,
) -> None:
    hw = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    async with session_factory() as session:
        user = User(
            casdoor_id="u-student-unlinked",
            email="unlinked@example.com",
            display_name="未关联学生",
            pool=UserPool.BIZ,
            status=UserStatus.ACTIVE,
        )
        session.add(user)
        await session.flush()
        session.add(
            TenantMember(
                tenant_id=seeded_teacher.home_tenant.id,
                user_id=user.id,
                role=MembershipRole.STUDENT,
                status=MembershipStatus.ACTIVE,
            )
        )
        await session.commit()
    token = mint_token(sub="u-student-unlinked")

    listed = await client.get("/student/assignments", headers=auth(token))
    assert listed.status_code == 200 and listed.json() == []
    single = await client.get(f"/student/submissions/{hw.submission_id}", headers=auth(token))
    assert single.status_code == 404
    assert single.json()["code"] == "student_not_linked"


async def test_teacher_and_school_admin_cannot_use_student_endpoints(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    seeded_school_admin: Any,
    mint_token: MintTokenFn,
) -> None:
    hw = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    for token in (mint_token(), mint_token(sub="u-school-admin-demo")):
        assert (await client.get("/student/assignments", headers=auth(token))).status_code == 404
        assert (
            await client.get(f"/student/submissions/{hw.submission_id}", headers=auth(token))
        ).status_code == 404
        assert (
            await client.post(f"/student/submissions/{hw.submission_id}/submit", headers=auth(token))
        ).status_code == 404


# ── start / get ─────────────────────────────────────────────────────────────


async def test_start_is_idempotent(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
) -> None:
    hw = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    first = await client.post(
        f"/student/submissions/{hw.submission_id}/start", headers=auth(seeded_student.token)
    )
    assert first.status_code == 200, first.text
    assert first.json()["status"] == "in_progress"
    async with session_factory() as session:
        started_at = (
            await session.execute(select(Submission.started_at).where(Submission.id == hw.submission_id))
        ).scalar_one()
    assert started_at is not None

    second = await client.post(
        f"/student/submissions/{hw.submission_id}/start", headers=auth(seeded_student.token)
    )
    assert second.status_code == 200
    assert second.json()["status"] == "in_progress"
    async with session_factory() as session:
        again = (
            await session.execute(select(Submission.started_at).where(Submission.id == hw.submission_id))
        ).scalar_one()
    assert again == started_at


async def test_get_strips_answers_and_signs_question_images(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
) -> None:
    hw = await make_homework(
        session_factory,
        seeded_teacher,
        seeded_student,
        seeded_class,
        questions=(SINGLE, MULTIPLE, FILL, SOLVE),
    )
    response = await client.get(
        f"/student/submissions/{hw.submission_id}", headers=auth(seeded_student.token)
    )
    assert response.status_code == 200, response.text
    for secret in SECRETS:
        assert secret not in response.text, secret
    # 标准答案原文也不在（单选 B 太短会误伤选项字母，挑长的）。
    assert "A,C" not in response.text

    body = response.json()
    assert body["status"] == "assigned" and body["answerMode"] == "both"
    first = body["items"][0]
    assert first["questionId"] == str(SINGLE.id)
    assert set(first["question"]) == {"number", "type", "stem", "options", "assets", "material"}
    assert first["question"]["options"][1] == {"key": "B", "content": "选项B"}
    [asset] = first["question"]["assets"]
    assert asset["role"] == "question"
    assert "expires=300" in asset["url"] and "key" not in asset
    assert QUESTION_ASSET_KEY.split("/")[-1] in asset["url"]  # 签的就是题图自己的对象
    assert first["question"]["material"]["content"] == MATERIAL_CONTENT
    assert first["answer"] == {"choiceKeys": None, "text": None, "images": [], "answeredAt": None}


async def test_other_students_submission_is_404_everywhere(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_second_student: SeededStudent,
    seeded_class: TeachingClass,
) -> None:
    hw = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    token = seeded_second_student.token
    base = f"/student/submissions/{hw.submission_id}"
    calls = [
        client.get(base, headers=auth(token)),
        client.post(f"{base}/start", headers=auth(token)),
        client.put(
            f"{base}/answers",
            json={"answers": [{"questionId": str(SINGLE.id), "choiceKeys": ["B"]}]},
            headers=auth(token),
        ),
        client.post(f"{base}/submit", headers=auth(token)),
        client.get(f"{base}/result", headers=auth(token)),
        client.post(
            f"{base}/answers/{SINGLE.id}/images",
            json={
                "key": f"submissions/{hw.submission_id}/{SINGLE.id}/0.jpg",
                "contentType": "image/jpeg",
                "width": 40,
                "height": 30,
            },
            headers=auth(token),
        ),
        client.delete(
            f"{base}/answers/{SINGLE.id}/images",
            params={"key": f"submissions/{hw.submission_id}/{SINGLE.id}/0.jpg"},
            headers=auth(token),
        ),
    ]
    for call in calls:
        response = await call
        assert response.status_code == 404, response.text
        assert response.json()["code"] == "not_found"
    unknown = await client.get(f"/student/submissions/{uuid4()}", headers=auth(seeded_student.token))
    assert unknown.status_code == 404

    async with session_factory() as session:
        submission = (
            await session.execute(select(Submission).where(Submission.id == hw.submission_id))
        ).scalar_one()
    assert submission.status is SubmissionStatus.ASSIGNED  # 越权调用一行都没改


# ── saveMyAnswers ───────────────────────────────────────────────────────────


async def test_save_writes_only_changed_questions(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
) -> None:
    hw = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    token = seeded_student.token
    first = await _save(
        client,
        token,
        hw.submission_id,
        [{"questionId": str(SINGLE.id), "choiceKeys": ["B"]}, {"questionId": str(FILL.id), "text": " 3 "}],
    )
    assert first.status_code == 200, first.text
    assert "savedAt" in first.json()

    async def answered() -> dict[UUID, SubmissionAnswer]:
        async with session_factory() as session:
            rows = await session.execute(
                select(SubmissionAnswer).where(SubmissionAnswer.submission_id == hw.submission_id)
            )
            return {row.question_id: row for row in rows.scalars()}

    before = await answered()
    assert set(before) == {SINGLE.id, FILL.id}
    assert before[SINGLE.id].choice_keys == ["B"] and before[FILL.id].answer_text == " 3 "

    # 单选没变、填空没给（不改），解答题新写——只有解答题的 answered_at 是新的。
    second = await _save(
        client,
        token,
        hw.submission_id,
        [{"questionId": str(SINGLE.id), "choiceKeys": ["B"]}, {"questionId": str(SOLVE.id), "text": "设 x"}],
    )
    assert second.status_code == 200
    after = await answered()
    assert after[SINGLE.id].answered_at == before[SINGLE.id].answered_at
    assert after[FILL.id].answer_text == " 3 "
    assert after[SOLVE.id].answer_text == "设 x"

    # 改选项 → answered_at 更新；清空文字 → 这一项置空。
    third = await _save(
        client,
        token,
        hw.submission_id,
        [{"questionId": str(SINGLE.id), "choiceKeys": ["C"]}, {"questionId": str(FILL.id), "text": ""}],
    )
    assert third.status_code == 200
    final = await answered()
    assert final[SINGLE.id].choice_keys == ["C"]
    assert final[SINGLE.id].answered_at > before[SINGLE.id].answered_at
    assert final[FILL.id].answer_text is None

    async with session_factory() as session:
        status = (
            await session.execute(select(Submission.status).where(Submission.id == hw.submission_id))
        ).scalar_one()
    assert status is SubmissionStatus.IN_PROGRESS

    view = await client.get(f"/student/submissions/{hw.submission_id}", headers=auth(token))
    assert view.json()["items"][0]["answer"]["choiceKeys"] == ["C"]


async def test_save_rejects_bad_payloads(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
) -> None:
    hw = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    token = seeded_student.token
    bad = [
        [{"questionId": str(uuid4()), "text": "不在这份作业里"}],
        [{"questionId": str(SINGLE.id), "choiceKeys": ["Z"]}],
        [{"questionId": str(SINGLE.id), "choiceKeys": ["A", "B"]}],  # 单选只能一个
        [{"questionId": str(SOLVE.id), "choiceKeys": ["A"]}],  # 解答题不收选项
        [{"questionId": str(FILL.id), "text": "x" * 5001}],
        [],
    ]
    for answers in bad:
        response = await _save(client, token, hw.submission_id, answers)
        assert response.status_code == 422, (answers, response.text)


async def test_save_in_photo_mode_rejects_text(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
) -> None:
    hw = await make_homework(
        session_factory, seeded_teacher, seeded_student, seeded_class, answer_mode=AnswerMode.PHOTO
    )
    response = await _save(
        client, seeded_student.token, hw.submission_id, [{"questionId": str(FILL.id), "text": "3"}]
    )
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"


async def test_save_after_due_or_closed_or_submitted_is_409(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    fake_queue: FakeTaskQueue,
) -> None:
    token = seeded_student.token
    answers = [{"questionId": str(FILL.id), "text": "3"}]
    late = await make_homework(
        session_factory, seeded_teacher, seeded_student, seeded_class, due_at=now() - timedelta(minutes=1)
    )
    response = await _save(client, token, late.submission_id, answers)
    assert response.status_code == 409 and response.json()["code"] == "assignment_past_due"

    closed = await make_homework(
        session_factory,
        seeded_teacher,
        seeded_student,
        seeded_class,
        status=AssignmentStatus.CLOSED,
        due_at=now() - timedelta(minutes=1),
    )
    response = await _save(client, token, closed.submission_id, answers)
    assert response.status_code == 409 and response.json()["code"] == "assignment_closed"  # 关闭优先于过期

    done = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    assert (
        await client.post(f"/student/submissions/{done.submission_id}/submit", headers=auth(token))
    ).status_code == 200
    response = await _save(client, token, done.submission_id, answers)
    assert response.status_code == 409 and response.json()["code"] == "resource_not_writable"


# ── submitMySubmission ──────────────────────────────────────────────────────


async def test_submit_scores_objective_and_queues_grading(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    fake_queue: FakeTaskQueue,
) -> None:
    hw = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    token = seeded_student.token
    saved = await _save(
        client,
        token,
        hw.submission_id,
        [
            {"questionId": str(SINGLE.id), "choiceKeys": ["B"]},  # 对
            {"questionId": str(MULTIPLE.id), "choiceKeys": ["A", "B"]},  # 错选 → 0
            {"questionId": str(FILL.id), "text": "三"},  # 归一化对不上 → 送自动给分
            {"questionId": str(SOLVE.id), "text": "2x=4，x=2"},  # 解答题 → 送自动给分
        ],
    )
    assert saved.status_code == 200, saved.text

    response = await client.post(f"/student/submissions/{hw.submission_id}/submit", headers=auth(token))
    assert response.status_code == 200, response.text
    assert response.json() == {"status": "grading", "autoScoredCount": 2, "pendingCount": 2}

    async with session_factory() as session:
        submission = (
            await session.execute(select(Submission).where(Submission.id == hw.submission_id))
        ).scalar_one()
        scores = {
            row.question_id: row
            for row in (
                await session.execute(
                    select(SubmissionScore).where(SubmissionScore.submission_id == hw.submission_id)
                )
            ).scalars()
        }
        runs = list(
            (
                await session.execute(select(GradingRun).where(GradingRun.submission_id == hw.submission_id))
            ).scalars()
        )
    assert submission.status is SubmissionStatus.AI_GRADING
    assert submission.submitted_at is not None
    assert Decimal(submission.total_score) == Decimal("4")
    assert set(scores) == {SINGLE.id, MULTIPLE.id}
    assert Decimal(scores[SINGLE.id].score) == Decimal("4")
    assert Decimal(scores[MULTIPLE.id].score) == Decimal("0")
    for row in scores.values():
        assert row.graded_by is GradedBy.AUTO and row.confirmed_at is not None
    [run] = runs
    assert run.status is ExtractionRunStatus.QUEUED
    assert run.attempt == 0
    assert run.idempotency_key == f"{hw.submission_id}:grade-v1"
    assert fake_queue.grading_calls == [(seeded_teacher.home_tenant.id, run.id)]

    again = await client.post(f"/student/submissions/{hw.submission_id}/submit", headers=auth(token))
    assert again.status_code == 409 and again.json()["code"] == "resource_not_writable"
    assert len(fake_queue.grading_calls) == 1

    # 批改中：学生视图不露分，成绩端点 404。
    view = await client.get(f"/student/submissions/{hw.submission_id}", headers=auth(token))
    assert view.json()["status"] == "grading"
    result = await client.get(f"/student/submissions/{hw.submission_id}/result", headers=auth(token))
    assert result.status_code == 404


async def test_submit_all_objective_correct_is_reviewed_without_run(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    fake_queue: FakeTaskQueue,
) -> None:
    hw = await make_homework(
        session_factory,
        seeded_teacher,
        seeded_student,
        seeded_class,
        questions=(SINGLE, MULTIPLE, FILL),
        partial_credit_multiple=True,
    )
    token = seeded_student.token
    await _save(
        client,
        token,
        hw.submission_id,
        [
            {"questionId": str(SINGLE.id), "choiceKeys": ["B"]},
            {"questionId": str(MULTIPLE.id), "choiceKeys": ["C", "A"]},
            {"questionId": str(FILL.id), "text": "３"},  # 全角数字归一化后相等
        ],
    )
    response = await client.post(f"/student/submissions/{hw.submission_id}/submit", headers=auth(token))
    assert response.json() == {"status": "grading", "autoScoredCount": 3, "pendingCount": 0}
    async with session_factory() as session:
        submission = (
            await session.execute(select(Submission).where(Submission.id == hw.submission_id))
        ).scalar_one()
        runs = (
            await session.execute(select(GradingRun).where(GradingRun.submission_id == hw.submission_id))
        ).all()
    # 终审 B-I1：每题都已确认（客观题 auto 判分）→ 交卷当场 R3 重算进 reviewed，不必等一次空写。
    assert submission.status is SubmissionStatus.REVIEWED
    assert submission.graded_at is not None
    assert Decimal(submission.total_score) == Decimal("12")
    assert runs == []
    assert fake_queue.grading_calls == []


async def test_submit_scores_choice_whose_standard_answer_is_letter_plus_option_text(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    fake_queue: FakeTaskQueue,
) -> None:
    """13 真实栈验收：识题入库的标准答案多是「B.选项原文」（库里单选 464/643），交卷时必须当场判分——
    此前它们全部落到 needs_review、被送去问模型，覆盖了客观题、白花一笔费用还要老师复核。"""
    abcd = ("A", "B", "C", "D")
    wordy_single = Q(uuid4(), "single", "B.“益”解释为“增添”。", "解析", Decimal("4"), options=abcd)
    wordy_multiple = Q(uuid4(), "multiple", "A.撩望┋D.瞭拨", "解析", Decimal("4"), options=abcd)
    hw = await make_homework(
        session_factory,
        seeded_teacher,
        seeded_student,
        seeded_class,
        questions=(wordy_single, wordy_multiple),
    )
    token = seeded_student.token
    await _save(
        client,
        token,
        hw.submission_id,
        [
            {"questionId": str(wordy_single.id), "choiceKeys": ["B"]},
            {"questionId": str(wordy_multiple.id), "choiceKeys": ["D", "A"]},
        ],
    )
    response = await client.post(f"/student/submissions/{hw.submission_id}/submit", headers=auth(token))
    assert response.json() == {"status": "grading", "autoScoredCount": 2, "pendingCount": 0}
    async with session_factory() as session:
        submission = (
            await session.execute(select(Submission).where(Submission.id == hw.submission_id))
        ).scalar_one()
    assert submission.status is SubmissionStatus.REVIEWED
    assert Decimal(submission.total_score) == Decimal("8")
    assert fake_queue.grading_calls == []


async def test_submit_all_objective_with_wrong_answers_is_reviewed(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    fake_queue: FakeTaskQueue,
) -> None:
    """全客观题、有错有空白：错与空白都是 auto 0 分且已确认，同样直接 reviewed；学生侧仍显示「批改中」。"""
    hw = await make_homework(
        session_factory, seeded_teacher, seeded_student, seeded_class, questions=(SINGLE, MULTIPLE)
    )
    token = seeded_student.token
    await _save(client, token, hw.submission_id, [{"questionId": str(SINGLE.id), "choiceKeys": ["A"]}])
    response = await client.post(f"/student/submissions/{hw.submission_id}/submit", headers=auth(token))
    assert response.status_code == 200, response.text
    assert response.json() == {"status": "grading", "autoScoredCount": 2, "pendingCount": 0}
    async with session_factory() as session:
        submission = (
            await session.execute(select(Submission).where(Submission.id == hw.submission_id))
        ).scalar_one()
    assert submission.status is SubmissionStatus.REVIEWED
    assert Decimal(submission.total_score) == Decimal("0")
    result = await client.get(f"/student/submissions/{hw.submission_id}/result", headers=auth(token))
    assert result.status_code == 404


async def test_submit_blank_answers_score_zero_without_run(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    fake_queue: FakeTaskQueue,
) -> None:
    """空白题直接 0 分、已确认（空白不送模型）；无标准答案的空白题例外——没有评分行，等教师。"""
    hw = await make_homework(
        session_factory, seeded_teacher, seeded_student, seeded_class, questions=(SOLVE, MISSING_FILL)
    )
    # 只有空白的文字（视同没写）。
    await _save(
        client, seeded_student.token, hw.submission_id, [{"questionId": str(SOLVE.id), "text": "   "}]
    )
    response = await client.post(
        f"/student/submissions/{hw.submission_id}/submit", headers=auth(seeded_student.token)
    )
    assert response.status_code == 200, response.text
    assert response.json() == {"status": "grading", "autoScoredCount": 1, "pendingCount": 1}
    async with session_factory() as session:
        scores = list(
            (
                await session.execute(
                    select(SubmissionScore).where(SubmissionScore.submission_id == hw.submission_id)
                )
            ).scalars()
        )
        submission = (
            await session.execute(select(Submission).where(Submission.id == hw.submission_id))
        ).scalar_one()
        runs = (
            await session.execute(select(GradingRun).where(GradingRun.submission_id == hw.submission_id))
        ).all()
    [score] = scores
    assert score.question_id == SOLVE.id and Decimal(score.score) == 0 and score.graded_by is GradedBy.AUTO
    assert submission.status is SubmissionStatus.AI_GRADED
    assert runs == [] and fake_queue.grading_calls == []


async def test_submit_succeeds_even_if_grading_signal_fails(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
) -> None:
    """信号发不出去（Redis 抖动）不影响交卷结果：运行已经落库，``grading_dispatch_tick`` 会兜底派发。"""
    broken = _BrokenQueue()
    app.dependency_overrides[task_queue] = lambda: broken
    try:
        hw = await make_homework(
            session_factory, seeded_teacher, seeded_student, seeded_class, questions=(SOLVE,)
        )
        await _save(
            client, seeded_student.token, hw.submission_id, [{"questionId": str(SOLVE.id), "text": "x=2"}]
        )
        response = await client.post(
            f"/student/submissions/{hw.submission_id}/submit", headers=auth(seeded_student.token)
        )
    finally:
        app.dependency_overrides.pop(task_queue, None)
    assert response.status_code == 200, response.text
    async with session_factory() as session:
        run = (
            await session.execute(select(GradingRun).where(GradingRun.submission_id == hw.submission_id))
        ).scalar_one()
    assert run.status is ExtractionRunStatus.QUEUED


async def test_submit_past_due_is_409(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    fake_queue: FakeTaskQueue,
) -> None:
    hw = await make_homework(
        session_factory, seeded_teacher, seeded_student, seeded_class, due_at=now() - timedelta(seconds=1)
    )
    response = await client.post(
        f"/student/submissions/{hw.submission_id}/submit", headers=auth(seeded_student.token)
    )
    assert response.status_code == 409 and response.json()["code"] == "assignment_past_due"


async def test_submit_closed_is_409(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    fake_queue: FakeTaskQueue,
) -> None:
    """终审 C-I4：作业关闭后交卷 409 ``assignment_closed``（已作答的提交也一样），什么都不写。"""
    hw = await make_homework(
        session_factory, seeded_teacher, seeded_student, seeded_class, questions=(SINGLE, SOLVE)
    )
    token = seeded_student.token
    saved = await _save(
        client, token, hw.submission_id, [{"questionId": str(SINGLE.id), "choiceKeys": ["B"]}]
    )
    assert saved.status_code == 200, saved.text
    async with session_factory() as session:
        await session.execute(
            update(Assignment).where(Assignment.id == hw.assignment_id).values(status=AssignmentStatus.CLOSED)
        )
        await session.commit()

    response = await client.post(f"/student/submissions/{hw.submission_id}/submit", headers=auth(token))
    assert response.status_code == 409, response.text
    assert response.json()["code"] == "assignment_closed"
    async with session_factory() as session:
        submission = (
            await session.execute(select(Submission).where(Submission.id == hw.submission_id))
        ).scalar_one()
        scores = (
            await session.execute(
                select(SubmissionScore).where(SubmissionScore.submission_id == hw.submission_id)
            )
        ).all()
    assert submission.status is SubmissionStatus.IN_PROGRESS
    assert submission.submitted_at is None
    assert scores == []
    assert fake_queue.grading_calls == []


# ── getMyResult ─────────────────────────────────────────────────────────────


async def test_result_only_after_publish(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    fake_queue: FakeTaskQueue,
) -> None:
    hw = await make_homework(
        session_factory, seeded_teacher, seeded_student, seeded_class, questions=(SINGLE, SOLVE, MISSING_FILL)
    )
    token = seeded_student.token
    await _save(
        client,
        token,
        hw.submission_id,
        [{"questionId": str(SINGLE.id), "choiceKeys": ["A"]}, {"questionId": str(SOLVE.id), "text": "x=2"}],
    )
    await client.post(f"/student/submissions/{hw.submission_id}/submit", headers=auth(token))
    for status in (SubmissionStatus.AI_GRADING, SubmissionStatus.AI_GRADED, SubmissionStatus.REVIEWED):
        async with session_factory() as session:
            await session.execute(
                update(Submission).where(Submission.id == hw.submission_id).values(status=status)
            )
            await session.commit()
        response = await client.get(f"/student/submissions/{hw.submission_id}/result", headers=auth(token))
        assert response.status_code == 404, status

    async with session_factory() as session:
        session.add(
            SubmissionScore(
                tenant_id=seeded_teacher.home_tenant.id,
                submission_id=hw.submission_id,
                question_id=SOLVE.id,
                score=Decimal("8"),
                graded_by=GradedBy.AI,
                ai_score=Decimal("8"),
                ai_comment="步骤完整，最后一步书写不规范",
                ai_key_points=[{"point": "列出方程", "earned": True}, {"point": "规范作答", "earned": False}],
                ai_confidence=Decimal("0.9"),
                confirmed_at=now(),
            )
        )
        await session.execute(
            update(Submission)
            .where(Submission.id == hw.submission_id)
            .values(status=SubmissionStatus.PUBLISHED, total_score=Decimal("8"), teacher_comment="继续加油")
        )
        await session.commit()

    response = await client.get(f"/student/submissions/{hw.submission_id}/result", headers=auth(token))
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["totalScore"] == 8 and body["maxScore"] == 16 and body["teacherComment"] == "继续加油"
    items = {item["questionId"]: item for item in body["items"]}
    single = items[str(SINGLE.id)]
    assert single["score"] == 0 and single["question"]["answer"] == "B"
    assert single["question"]["analysis"] == SINGLE.analysis
    assert {asset["role"] for asset in single["question"]["assets"]} == {"question", "answer"}
    assert single["answer"]["choiceKeys"] == ["A"]
    solve = items[str(SOLVE.id)]
    assert solve["score"] == 8 and solve["comment"] == "步骤完整，最后一步书写不规范"
    assert solve["keyPoints"] == [
        {"point": "列出方程", "earned": True},
        {"point": "规范作答", "earned": False},
    ]
    missing = items[str(MISSING_FILL.id)]
    assert missing["score"] is None and missing["question"]["answer"] is None
    assert "tags" not in single["question"] and "answerStatus" not in response.text


# ── recompute_submission（T6c/T7 用）────────────────────────────────────────


async def test_recompute_submission_moves_between_ai_graded_and_reviewed(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    fake_queue: FakeTaskQueue,
) -> None:
    """R3：每题都有分且已确认 → ``reviewed``（记 ``graded_at``）；有一题被驳回（``score`` 置空）→
    回到 ``ai_graded``。
    还没交的提交被教师逐题打满也进 ``reviewed``。总分只加非空分。
    """
    hw = await make_homework(
        session_factory, seeded_teacher, seeded_student, seeded_class, questions=(SINGLE, MULTIPLE)
    )
    token = seeded_student.token
    await _save(
        client,
        token,
        hw.submission_id,
        [
            {"questionId": str(SINGLE.id), "choiceKeys": ["B"]},
            {"questionId": str(MULTIPLE.id), "choiceKeys": ["A"]},
        ],
    )
    await client.post(f"/student/submissions/{hw.submission_id}/submit", headers=auth(token))

    async def state() -> tuple[SubmissionStatus, Decimal, Any]:
        async with session_factory() as session:
            row = (
                await session.execute(select(Submission).where(Submission.id == hw.submission_id))
            ).scalar_one()
            return row.status, Decimal(row.total_score), row.graded_at

    # 全客观题：交卷时已经重算进 reviewed（终审 B-I1）；再重算一次保持不变。
    assert (await state())[0] is SubmissionStatus.REVIEWED
    async with session_factory() as session:
        await recompute_submission(session, submission_id=hw.submission_id, now=now())
        await session.commit()
    status, total, graded_at = await state()
    assert status is SubmissionStatus.REVIEWED and total == Decimal("4") and graded_at is not None

    async with session_factory() as session:
        await session.execute(
            update(SubmissionScore)
            .where(
                SubmissionScore.submission_id == hw.submission_id, SubmissionScore.question_id == SINGLE.id
            )
            .values(score=None)
        )
        await recompute_submission(session, submission_id=hw.submission_id, now=now())
        await session.commit()
    status, total, _ = await state()
    assert status is SubmissionStatus.AI_GRADED and total == Decimal("0")

    # 没交的提交：教师逐题打满 → reviewed；缺一题 → 状态不动。
    paper = await make_homework(
        session_factory, seeded_teacher, seeded_student, seeded_class, questions=(SINGLE, SOLVE)
    )
    async with session_factory() as session:
        session.add(
            SubmissionScore(
                tenant_id=seeded_teacher.home_tenant.id,
                submission_id=paper.submission_id,
                question_id=SINGLE.id,
                score=Decimal("4"),
                graded_by=GradedBy.TEACHER,
                confirmed_at=now(),
            )
        )
        await session.flush()
        await recompute_submission(session, submission_id=paper.submission_id, now=now())
        await session.commit()
        status = (
            await session.execute(select(Submission.status).where(Submission.id == paper.submission_id))
        ).scalar_one()
    assert status is SubmissionStatus.ASSIGNED
    async with session_factory() as session:
        session.add(
            SubmissionScore(
                tenant_id=seeded_teacher.home_tenant.id,
                submission_id=paper.submission_id,
                question_id=SOLVE.id,
                score=Decimal("7.5"),
                graded_by=GradedBy.TEACHER,
                confirmed_at=now(),
            )
        )
        await session.flush()
        await recompute_submission(session, submission_id=paper.submission_id, now=now())
        await session.commit()
        row = (
            await session.execute(select(Submission).where(Submission.id == paper.submission_id))
        ).scalar_one()
    assert row.status is SubmissionStatus.REVIEWED and Decimal(row.total_score) == Decimal("11.5")


async def test_start_on_closed_or_past_due_unstarted_is_409(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
) -> None:
    closed = await make_homework(
        session_factory, seeded_teacher, seeded_student, seeded_class, status=AssignmentStatus.CLOSED
    )
    late = await make_homework(
        session_factory, seeded_teacher, seeded_student, seeded_class, due_at=now() - timedelta(minutes=1)
    )
    for hw, code in ((closed, "assignment_closed"), (late, "assignment_past_due")):
        response = await client.post(
            f"/student/submissions/{hw.submission_id}/start", headers=auth(seeded_student.token)
        )
        assert response.status_code == 409, response.text
        assert response.json()["code"] == code
