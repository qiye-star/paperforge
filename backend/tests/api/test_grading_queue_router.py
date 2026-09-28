"""``/queue/grading``：``getGradingQueue`` / ``resumeGradingQueue``（docs/plan/13 R6/R20，Task 6c）。

计数只数自己任教班级的提交（queued 含 retry_wait）；暂停是租户级的；恢复清暂停与连续失败计数、不动运行；
学生与学校管理员 404。
"""

from __future__ import annotations

from datetime import UTC, datetime
from uuid import UUID, uuid4

from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.models.billing import TenantSettings
from jianti_adapters.db.models.teaching import GradingRun, Submission, TeachingClass
from tests.api._student_env import auth, make_homework
from tests.api.conftest import MintTokenFn, SeededStudent, SeededTeacher

SessionFactory = async_sessionmaker[AsyncSession]


async def _run(session_factory: SessionFactory, submission_id: UUID, tenant_id: UUID, status: str) -> None:
    async with session_factory() as session:
        fields: dict[str, object] = {}
        if status == "running":
            fields = {
                "lease_owner": "w-1",
                "lease_expires_at": datetime(2099, 1, 1, tzinfo=UTC),
                "attempt": 1,
            }
        session.add(
            GradingRun(
                tenant_id=tenant_id,
                submission_id=submission_id,
                status=status,
                idempotency_key=f"{submission_id}:{uuid4()}",
                **fields,
            )
        )
        await session.commit()


async def _other_class_submission(
    session_factory: SessionFactory, teacher: SeededTeacher, homework_assignment_id: UUID, student_id: UUID
) -> UUID:
    """同租户、但 ``seeded_teacher`` 不任教的班里的一份提交。"""
    async with session_factory() as session:
        klass = TeachingClass(
            tenant_id=teacher.home_tenant.id,
            name="别人的班",
            grade="七年级",
            subject="数学",
            school_year="2026",
        )
        session.add(klass)
        await session.flush()
        submission = Submission(
            tenant_id=teacher.home_tenant.id,
            assignment_id=homework_assignment_id,
            class_id=klass.id,
            student_id=student_id,
            status="ai_grading",
        )
        session.add(submission)
        await session.commit()
        return submission.id


async def test_counts_only_taught_classes_and_folds_retry_wait_into_queued(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_second_student: SeededStudent,
    seeded_class: TeachingClass,
) -> None:
    tenant_id = seeded_teacher.home_tenant.id
    homework = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    for status in ("queued", "retry_wait", "running", "failed", "complete"):
        await _run(session_factory, homework.submission_id, tenant_id, status)
    foreign = await _other_class_submission(
        session_factory, seeded_teacher, homework.assignment_id, seeded_second_student.student.id
    )
    await _run(session_factory, foreign, tenant_id, "queued")

    response = await client.get("/queue/grading", headers=auth(mint_token()))

    assert response.status_code == 200
    assert response.json() == {"paused": False, "pauseReason": None, "queued": 2, "running": 1, "failed": 1}


async def test_resume_clears_the_tenant_pause(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
) -> None:
    tenant_id = seeded_teacher.home_tenant.id
    homework = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    await _run(session_factory, homework.submission_id, tenant_id, "queued")
    reason = "连续 3 次自动给分失败，已暂停批改队列。"
    async with session_factory() as session:
        session.add(
            TenantSettings(
                tenant_id=tenant_id,
                grading_paused=True,
                grading_pause_reason=reason,
                grading_paused_at=datetime(2026, 9, 1, tzinfo=UTC),
                grading_failure_streak=3,
            )
        )
        await session.commit()
    token = mint_token()

    paused = await client.get("/queue/grading", headers=auth(token))
    assert paused.json() == {"paused": True, "pauseReason": reason, "queued": 1, "running": 0, "failed": 0}

    resumed = await client.post("/queue/grading/resume", headers=auth(token))
    assert resumed.status_code == 200
    assert resumed.json() == {"paused": False, "pauseReason": None, "queued": 1, "running": 0, "failed": 0}
    async with session_factory() as session:
        row = await session.get(TenantSettings, tenant_id)
        assert row is not None
        assert row.grading_failure_streak == 0
        assert row.grading_paused_at is None

    # 没暂停时再恢复一次是无害的 no-op。
    again = await client.post("/queue/grading/resume", headers=auth(token))
    assert again.status_code == 200
    assert again.json()["paused"] is False


async def test_teacher_without_classes_sees_zero_counts(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    response = await client.get("/queue/grading", headers=auth(mint_token()))
    assert response.status_code == 200
    assert response.json() == {"paused": False, "pauseReason": None, "queued": 0, "running": 0, "failed": 0}


async def test_student_and_school_admin_get_404(
    client: AsyncClient, mint_token: MintTokenFn, seeded_student: SeededStudent, seeded_school_admin: object
) -> None:
    admin_token = mint_token(sub="u-school-admin-demo")
    for token in (seeded_student.token, admin_token):
        assert (await client.get("/queue/grading", headers=auth(token))).status_code == 404
        assert (await client.post("/queue/grading/resume", headers=auth(token))).status_code == 404
