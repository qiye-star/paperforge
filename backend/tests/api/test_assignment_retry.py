"""作业交后重练（docs/plan/13c）：解锁三条件、原题 / 换题、不碰成绩与批改、教师只读视图。

练习会话的判题、错题、两轮自判交卷复用自主练习，这里只钉重练自己的规则。
"""

from __future__ import annotations

from datetime import timedelta
from typing import Any
from uuid import UUID

import pytest
from httpx import AsyncClient
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import (
    RetryQuestionMode,
    RetryReveal,
    SubmissionStatus,
)
from jianti_adapters.db.models.identity import User
from jianti_adapters.db.models.teaching import (
    Assignment,
    GradingRun,
    MistakeBook,
    PracticeSession,
    Submission,
    SubmissionScore,
    TeachingClass,
)
from jianti_core.time import now
from tests.api._learning_seed import PracticePool, seed_practice_pool
from tests.api._review_seed import set_status
from tests.api._student_env import (
    FILL,
    MULTIPLE,
    QUESTIONS,
    SINGLE,
    SOLVE,
    Q,
    SessionFactory,
    auth,
    make_homework,
)
from tests.api.conftest import MintTokenFn, SeededStudent, SeededTeacher

RIGHT = {
    SINGLE.id: {"choiceKeys": ["B"]},
    MULTIPLE.id: {"choiceKeys": ["A", "C"]},
    FILL.id: {"text": "3"},
    SOLVE.id: {"text": "x = 2", "selfJudgedCorrect": True},
}


async def _configure(
    session_factory: SessionFactory,
    assignment_id: UUID,
    *,
    enabled: bool = True,
    reveal: RetryReveal = RetryReveal.AFTER_SUBMIT,
    mode: RetryQuestionMode = RetryQuestionMode.ORIGINAL,
    **more: object,
) -> None:
    async with session_factory() as session:
        await session.execute(
            update(Assignment)
            .where(Assignment.id == assignment_id)
            .values(retry_enabled=enabled, retry_reveal=reveal, retry_question_mode=mode, **more)
        )
        await session.commit()


async def _start(client: AsyncClient, token: str, submission_id: UUID) -> Any:
    return await client.post(f"/student/assignments/{submission_id}/retries", headers=auth(token))


async def _answers(
    client: AsyncClient, token: str, session_id: str, by_question: dict[UUID, dict[str, Any]]
) -> Any:
    body = {"answers": [{"questionId": str(qid), **value} for qid, value in by_question.items()]}
    return await client.post(f"/student/practice/{session_id}/submit", json=body, headers=auth(token))


# ── 解锁三条件 ───────────────────────────────────────────────────────────────


async def test_locked_until_enabled_submitted_and_revealed(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
) -> None:
    hw = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    token, sid = seeded_student.token, hw.submission_id

    await _configure(session_factory, hw.assignment_id, enabled=False)
    await set_status(session_factory, sid, SubmissionStatus.PUBLISHED)
    response = await _start(client, token, sid)
    assert (response.status_code, response.json()["code"], response.json()["extra"]["reason"]) == (
        409,
        "retry_unavailable",
        "disabled",
    )

    await _configure(session_factory, hw.assignment_id)
    await set_status(session_factory, sid, SubmissionStatus.IN_PROGRESS)
    response = await _start(client, token, sid)
    assert (response.status_code, response.json()["extra"]["reason"]) == (409, "not_submitted")

    await _configure(session_factory, hw.assignment_id, reveal=RetryReveal.AFTER_PUBLISHED)
    await set_status(session_factory, sid, SubmissionStatus.REVIEWED)
    response = await _start(client, token, sid)
    assert (response.status_code, response.json()["extra"]["reason"]) == (409, "not_revealed")

    await set_status(session_factory, sid, SubmissionStatus.PUBLISHED)
    assert (await _start(client, token, sid)).status_code == 200


async def test_after_submit_and_after_due_policies(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
) -> None:
    hw = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    token, sid = seeded_student.token, hw.submission_id
    await set_status(session_factory, sid, SubmissionStatus.SUBMITTED)

    await _configure(session_factory, hw.assignment_id, reveal=RetryReveal.AFTER_SUBMIT)
    assert (await _start(client, token, sid)).status_code == 200

    # after_due：截止时间还没到 → 409，并告诉学生几点
    due = now() + timedelta(hours=3)
    await _configure(session_factory, hw.assignment_id, reveal=RetryReveal.AFTER_DUE, due_at=due)
    blocked = await _start(client, token, sid)
    assert blocked.status_code == 409 and blocked.json()["extra"]["reason"] == "not_revealed"
    assert blocked.json()["extra"]["revealAt"].startswith(due.strftime("%Y-%m-%dT%H"))
    await _configure(
        session_factory, hw.assignment_id, reveal=RetryReveal.AFTER_DUE, due_at=now() - timedelta(minutes=1)
    )
    assert (await _start(client, token, sid)).status_code == 200

    # 没有截止时间的 after_due 按发布算
    await _configure(session_factory, hw.assignment_id, reveal=RetryReveal.AFTER_DUE, due_at=None)
    unpublished = await _start(client, token, sid)
    assert (unpublished.status_code, unpublished.json()["extra"]["reason"]) == (409, "not_revealed")
    assert "revealAt" not in unpublished.json()["extra"] or unpublished.json()["extra"]["revealAt"] is None
    await set_status(session_factory, sid, SubmissionStatus.PUBLISHED)
    assert (await _start(client, token, sid)).status_code == 200


async def test_closed_and_late_submitted_assignments_can_still_retry(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
) -> None:
    from jianti_adapters.db.enums import AssignmentStatus

    hw = await make_homework(
        session_factory,
        seeded_teacher,
        seeded_student,
        seeded_class,
        status=AssignmentStatus.CLOSED,
        due_at=now() - timedelta(days=1),
    )
    await set_status(session_factory, hw.submission_id, SubmissionStatus.SUBMITTED)
    await _configure(session_factory, hw.assignment_id, reveal=RetryReveal.AFTER_SUBMIT)
    assert (await _start(client, seeded_student.token, hw.submission_id)).status_code == 200


# ── 原题模式 ─────────────────────────────────────────────────────────────────


async def test_original_mode_session_shape_resume_and_submit(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
) -> None:
    hw = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    await _configure(session_factory, hw.assignment_id)
    await set_status(session_factory, hw.submission_id, SubmissionStatus.SUBMITTED)
    token = seeded_student.token

    started = await _start(client, token, hw.submission_id)
    assert started.status_code == 200, started.text
    body = started.json()
    assert body["mode"] == "assignment_retry" and body["assignmentId"] == str(hw.assignment_id)
    assert body["retrySubmissionId"] == str(hw.submission_id)
    assert [item["questionId"] for item in body["questions"]] == [str(q.id) for q in QUESTIONS]
    assert body["results"] is None
    assert "解析" not in started.text  # 出题时不含解析

    again = await _start(client, token, hw.submission_id)
    assert again.json()["id"] == body["id"]  # 续做同一次

    # 重练不进自主练习列表
    listing = await client.get("/student/practice", headers=auth(token))
    assert listing.json() == []

    result = await _answers(client, token, body["id"], RIGHT)
    assert result.status_code == 200, result.text
    assert result.json()["score"] == 100.0
    assert all(item["correct"] is True for item in result.json()["items"])
    assert "单选解析" in result.text  # 公布之后，结果里就有标准答案与解析

    # 已交：再开新的一次；记录页看得到第一次
    second = await _start(client, token, hw.submission_id)
    assert second.json()["id"] != body["id"]
    overview = await client.get(f"/student/assignments/{hw.submission_id}/retries", headers=auth(token))
    data = overview.json()
    assert data["unlocked"] is True and data["settings"]["reveal"] == "after_submit"
    assert [a["score"] for a in data["attempts"]][-1] == {"correct": 4, "total": 4}
    assert data["attempts"][0]["finishedAt"] is None  # 最近的一次还没交完


async def test_wrong_answers_enter_the_mistake_book_immediately(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
) -> None:
    hw = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    await _configure(session_factory, hw.assignment_id)
    await set_status(session_factory, hw.submission_id, SubmissionStatus.SUBMITTED)
    started = (await _start(client, seeded_student.token, hw.submission_id)).json()
    wrong = {**RIGHT, SINGLE.id: {"choiceKeys": ["A"]}}
    result = await _answers(client, seeded_student.token, started["id"], wrong)
    assert result.json()["score"] == 75.0
    async with session_factory() as session:
        book = (
            (
                await session.execute(
                    select(MistakeBook).where(MistakeBook.student_id == seeded_student.student.id)
                )
            )
            .scalars()
            .all()
        )
    assert [row.question_id for row in book] == [SINGLE.id] and book[0].source.value == "practice"


async def test_submit_is_blocked_when_the_teacher_tightens_the_policy(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
) -> None:
    hw = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    await _configure(session_factory, hw.assignment_id)
    await set_status(session_factory, hw.submission_id, SubmissionStatus.SUBMITTED)
    started = (await _start(client, seeded_student.token, hw.submission_id)).json()

    await _configure(session_factory, hw.assignment_id, reveal=RetryReveal.AFTER_PUBLISHED)
    blocked = await _answers(client, seeded_student.token, started["id"], RIGHT)
    assert (blocked.status_code, blocked.json()["code"]) == (409, "retry_unavailable")
    async with session_factory() as session:
        row = await session.get(PracticeSession, UUID(started["id"]))
    assert row is not None and row.finished_at is None and row.results is None


async def test_retry_touches_no_grading_score_or_submission(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
) -> None:
    hw = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    await _configure(session_factory, hw.assignment_id)
    await set_status(session_factory, hw.submission_id, SubmissionStatus.PUBLISHED)

    async def snapshot() -> tuple[Any, ...]:
        async with session_factory() as session:
            submission = (
                await session.execute(select(Submission).where(Submission.id == hw.submission_id))
            ).scalar_one()
            counts = [
                (await session.execute(select(func.count()).select_from(model))).scalar_one()
                for model in (GradingRun, SubmissionScore)
            ]
            return submission.status, submission.total_score, submission.updated_at, *counts

    before = await snapshot()
    started = (await _start(client, seeded_student.token, hw.submission_id)).json()
    await _answers(client, seeded_student.token, started["id"], RIGHT)
    assert await snapshot() == before


# ── 权限与隔离 ───────────────────────────────────────────────────────────────


async def test_other_students_and_teachers_get_404(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_second_student: SeededStudent,
    seeded_class: TeachingClass,
    mint_token: MintTokenFn,
) -> None:
    hw = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    await _configure(session_factory, hw.assignment_id)
    await set_status(session_factory, hw.submission_id, SubmissionStatus.SUBMITTED)
    started = (await _start(client, seeded_student.token, hw.submission_id)).json()

    for token in (seeded_second_student.token, mint_token()):
        assert (await _start(client, token, hw.submission_id)).status_code == 404
        overview = await client.get(f"/student/assignments/{hw.submission_id}/retries", headers=auth(token))
        assert overview.status_code == 404
    # 别人的重练会话也读不到
    other = await client.get(f"/student/practice/{started['id']}", headers=auth(seeded_second_student.token))
    assert other.status_code == 404


# ── 换题模式 ─────────────────────────────────────────────────────────────────


@pytest.fixture
async def pool(
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_second_teacher: User,
) -> PracticePool:
    return await seed_practice_pool(session_factory, seeded_teacher, seeded_second_teacher)


async def test_swap_mode_replaces_questions_from_the_school_pool_and_falls_back(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    pool: PracticePool,
) -> None:
    def q(question: Any, max_score: int = 4) -> Q:
        from decimal import Decimal

        return Q(
            question.id,
            question.type.value,
            question.answer,
            "解析",
            Decimal(max_score),
            options=("A", "B", "C", "D"),
        )

    # 原题 = 池里的 single（可换成 single_b / physics）和 solve（解答题，池里没有同类 → 退回原题）
    originals = (q(pool.single), q(pool.solve, 10))
    hw = await make_homework(
        session_factory, seeded_teacher, seeded_student, seeded_class, questions=originals
    )
    await _configure(session_factory, hw.assignment_id, mode=RetryQuestionMode.SWAP)
    await set_status(session_factory, hw.submission_id, SubmissionStatus.SUBMITTED)

    body = (await _start(client, seeded_student.token, hw.submission_id)).json()
    picked = [UUID(item["questionId"]) for item in body["questions"]]
    assert picked[0] in {pool.single_b.id, pool.physics.id} and picked[0] != pool.single.id
    assert picked[1] == pool.solve.id  # 没有可换的题：退回原题

    async with session_factory() as session:
        row = await session.get(PracticeSession, UUID(body["id"]))
    assert row is not None and row.filters_json is not None
    assert [item["origin"] for item in row.filters_json["items"]] == ["swapped", "original"]
    # 池外的题（私人题、无答案题、别租户的题）永远不会被换进来
    invalid = {pool.private.id, pool.missing.id, pool.blank_answer.id, pool.other_tenant.id, pool.pending.id}
    assert not invalid & set(picked)


async def test_swap_avoids_questions_seen_in_earlier_attempts(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    pool: PracticePool,
    mint_token: MintTokenFn,
) -> None:
    from decimal import Decimal

    original = Q(
        pool.single.id, "single", pool.single.answer, "解析", Decimal(4), options=("A", "B", "C", "D")
    )
    hw = await make_homework(
        session_factory, seeded_teacher, seeded_student, seeded_class, questions=(original,)
    )
    await _configure(session_factory, hw.assignment_id, mode=RetryQuestionMode.SWAP)
    await set_status(session_factory, hw.submission_id, SubmissionStatus.SUBMITTED)

    seen: list[UUID] = []
    for _ in range(2):
        body = (await _start(client, seeded_student.token, hw.submission_id)).json()
        seen.append(UUID(body["questions"][0]["questionId"]))
        done = await _answers(client, seeded_student.token, body["id"], {seen[-1]: {"choiceKeys": ["A"]}})
        assert done.status_code == 200
    assert seen[0] != seen[1]  # 池里有两个可换的题，第二次优先换没见过的

    # 教师端每题正确率按原题位置汇总：两次都是换题
    stats = await client.get(f"/assignments/{hw.assignment_id}/retries/questions", headers=auth(mint_token()))
    assert [(x["position"], x["attempted"], x["swapped"]) for x in stats.json()] == [(0, 2, 2)]


# ── 老师的设置与只读视图 ─────────────────────────────────────────────────────


async def test_teacher_settings_endpoint_and_defaults(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    mint_token: MintTokenFn,
) -> None:
    hw = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    url = f"/assignments/{hw.assignment_id}/retry-settings"
    body = {"enabled": True, "reveal": "after_due", "questionMode": "swap"}
    response = await client.put(url, json=body, headers=auth(mint_token()))
    assert response.status_code == 200, response.text
    data = response.json()
    assert (data["retryEnabled"], data["retryReveal"], data["retryQuestionMode"]) == (
        True,
        "after_due",
        "swap",
    )
    # 学生调这个接口 404
    assert (await client.put(url, json=body, headers=auth(seeded_student.token))).status_code == 404


async def test_teacher_views_ignore_the_reveal_policy_and_respect_scope(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_second_student: SeededStudent,
    seeded_class: TeachingClass,
    mint_token: MintTokenFn,
) -> None:
    hw = await make_homework(
        session_factory, seeded_teacher, seeded_student, seeded_class, second_student=seeded_second_student
    )
    await _configure(session_factory, hw.assignment_id, reveal=RetryReveal.AFTER_SUBMIT)
    await set_status(session_factory, hw.submission_id, SubmissionStatus.SUBMITTED)
    started = (await _start(client, seeded_student.token, hw.submission_id)).json()
    wrong = {**RIGHT, SINGLE.id: {"choiceKeys": ["A"]}}
    await _answers(client, seeded_student.token, started["id"], wrong)
    # 老师把公布策略改到很晚——老师的视图不受影响
    await _configure(session_factory, hw.assignment_id, reveal=RetryReveal.AFTER_PUBLISHED)

    teacher = auth(mint_token())
    summary = await client.get(f"/assignments/{hw.assignment_id}/retries", headers=teacher)
    assert summary.status_code == 200, summary.text
    rows = {row["studentId"]: row for row in summary.json()}
    mine = rows[str(seeded_student.student.id)]
    assert (mine["attempts"], mine["latest"], mine["best"]) == (
        1,
        {"correct": 3, "total": 4},
        {"correct": 3, "total": 4},
    )
    other = rows[str(seeded_second_student.student.id)]
    assert (other["attempts"], other["latest"], other["best"], other["lastAt"]) == (0, None, None, None)

    detail = await client.get(
        f"/assignments/{hw.assignment_id}/retries/students/{seeded_student.student.id}", headers=teacher
    )
    assert detail.status_code == 200, detail.text
    attempt = detail.json()["attempts"][0]
    assert attempt["score"] == {"correct": 3, "total": 4}
    by_position = {q["position"]: q for q in attempt["questions"]}
    assert by_position[0]["correct"] is False and by_position[0]["answer"]["choiceKeys"] == ["A"]
    assert "单选解析" in detail.text  # 老师看得到标准答案与解析
    assert by_position[0]["origin"] == "original"

    stats = await client.get(f"/assignments/{hw.assignment_id}/retries/questions", headers=teacher)
    assert [(s["position"], s["attempted"], s["correct"]) for s in stats.json()] == [
        (0, 1, 0),
        (1, 1, 1),
        (2, 1, 1),
        (3, 1, 1),
    ]

    # 学生调教师端 404；越权的 classId 404
    assert (
        await client.get(f"/assignments/{hw.assignment_id}/retries", headers=auth(seeded_student.token))
    ).status_code == 404
    assert (
        await client.get(
            f"/assignments/{hw.assignment_id}/retries?classId={seeded_class.tenant_id}", headers=teacher
        )
    ).status_code == 404


async def test_teacher_cannot_read_another_tenants_or_untaught_assignment(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    seeded_second_teacher: User,
    mint_token: MintTokenFn,
) -> None:
    hw = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    stranger = auth(mint_token(sub=seeded_second_teacher.casdoor_id))
    for suffix in ("", "/questions", f"/students/{seeded_student.student.id}"):
        response = await client.get(f"/assignments/{hw.assignment_id}/retries{suffix}", headers=stranger)
        assert response.status_code == 404, suffix


async def test_retry_mode_cannot_be_created_as_free_practice(
    client: AsyncClient, seeded_student: SeededStudent
) -> None:
    response = await client.post(
        "/student/practice", json={"mode": "assignment_retry", "count": 5}, headers=auth(seeded_student.token)
    )
    assert response.status_code == 422
