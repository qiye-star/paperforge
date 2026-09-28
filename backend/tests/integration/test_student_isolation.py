"""学生交卷的并发与隔离（docs/plan/13 Task 5）：真实 PostgreSQL、真实多连接（``committed_engine``，
``NullPool``）。

- 同一份作业的两名学生**同时**交各自的卷：互不影响——各自的评分行、各自的批改运行、各自的状态。
- 同一份提交**并发**交两次：``SELECT … FOR UPDATE`` 让第二个请求在行锁上等第一个提交完，醒来看到已交卷 →
  ``ResourceNotWritableError``；评分行与批改运行都只有一份（幂等键唯一约束从来没被撞到）。
- 学生按 ``student_id`` 查不到别人的提交（``load_my_submission`` 404）。

api 测试的 SQLite 忽略 ``FOR UPDATE``，这几条只能在这里验证。数据真的提交了，teardown 自己按外键顺序删掉
（教学表先于 ``committed_tenant`` 的清理——它会删题目，而 ``assignment_items`` 对题目是 RESTRICT）。
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from dataclasses import dataclass
from decimal import Decimal
from uuid import UUID, uuid4

import pytest
import pytest_asyncio
from sqlalchemy import func, select, text, update
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession

from jianti_adapters.db.models import (
    Assignment,
    AssignmentClass,
    AssignmentItem,
    GradingRun,
    Student,
    Submission,
    SubmissionAnswer,
    SubmissionScore,
    TeachingClass,
)
from jianti_adapters.teaching import answers_repository
from jianti_adapters.teaching.submission_service import submit_submission
from jianti_core.errors import NotFoundError, ResourceNotWritableError
from jianti_core.time import now
from jianti_core.types import Role, TenantContext
from jianti_domains.enums import ExtractionRunStatus, GradedBy, SubmissionStatus
from tests.integration._seed import SeedFactory
from tests.integration.conftest import CommittedTenantFactory


@dataclass(frozen=True, slots=True)
class Env:
    tenant_id: UUID
    single_id: UUID
    solve_id: UUID
    assignment_id: UUID
    #: (学生 user_id, 学生档案 id, 提交 id)
    students: tuple[tuple[UUID, UUID, UUID], ...]

    def ctx(self, index: int) -> TenantContext:
        return TenantContext(tenant_id=self.tenant_id, role=Role.STUDENT, user_id=self.students[index][0])


_CLEANUP = (
    text("DELETE FROM grading_runs WHERE tenant_id = :tid"),
    text("DELETE FROM submission_scores WHERE tenant_id = :tid"),
    text("DELETE FROM submission_answers WHERE tenant_id = :tid"),
    text("DELETE FROM submissions WHERE tenant_id = :tid"),
    text("DELETE FROM assignment_items WHERE tenant_id = :tid"),
    text("DELETE FROM assignment_classes WHERE tenant_id = :tid"),
    text("DELETE FROM assignments WHERE tenant_id = :tid"),
    text("DELETE FROM class_students WHERE tenant_id = :tid"),
    text("DELETE FROM students WHERE tenant_id = :tid"),
    text("DELETE FROM teaching_classes WHERE tenant_id = :tid"),
)


def _snapshot(number: int, question_type: str, answer: str) -> dict[str, object]:
    return {
        "number": str(number),
        "type": question_type,
        "stem": f"第 {number} 题",
        "options": [{"key": key, "content": key} for key in "ABCD"] if question_type == "single" else [],
        "answer": answer,
        "analysis": "",
        "answerStatus": "present",
        "tags": [],
        "sectionId": "choice",
        "assets": [],
        "material": None,
    }


@pytest_asyncio.fixture(loop_scope="session")
async def env(committed_engine: AsyncEngine, committed_tenant: CommittedTenantFactory) -> AsyncIterator[Env]:
    tenant = await committed_tenant.tenant(kind="school", name="交卷并发测试校")
    user_ids: list[UUID] = []
    async with AsyncSession(committed_engine, expire_on_commit=False) as session, session.begin():
        seed = SeedFactory(session)
        document = await seed.document(tenant.id)
        section = await seed.section(document)
        single = await seed.question(document, section, "1", type="single", answer="B")
        solve = await seed.question(document, section, "2", type="answer", answer="x = 2")
        paper = await seed.paper(tenant)
        klass = TeachingClass(tenant_id=tenant.id, name="一班", grade="七年级", school_year="2026")
        session.add(klass)
        assignment = Assignment(
            tenant_id=tenant.id,
            paper_id=paper.id,
            title="并发作业",
            assignment_code=uuid4().hex[:8].upper(),
            total_score=Decimal("14"),
        )
        session.add(assignment)
        await session.flush()
        session.add(AssignmentClass(tenant_id=tenant.id, assignment_id=assignment.id, class_id=klass.id))
        session.add_all(
            [
                AssignmentItem(
                    tenant_id=tenant.id,
                    assignment_id=assignment.id,
                    question_id=single.id,
                    position=0,
                    max_score=Decimal("4"),
                    snapshot=_snapshot(1, "single", "B"),
                ),
                AssignmentItem(
                    tenant_id=tenant.id,
                    assignment_id=assignment.id,
                    question_id=solve.id,
                    position=1,
                    max_score=Decimal("10"),
                    snapshot=_snapshot(2, "answer", "x = 2"),
                ),
            ]
        )
        students: list[tuple[UUID, UUID, UUID]] = []
        for index, choice in enumerate(("B", "C")):
            user = await seed.user(casdoor_id=f"u-iso-{uuid4().hex[:10]}")
            user_ids.append(user.id)
            await seed.tenant_member(tenant, user, role="student")
            student = Student(
                tenant_id=tenant.id, student_no=f"S{index}", name=f"学生{index}", user_id=user.id
            )
            session.add(student)
            await session.flush()
            submission = Submission(
                tenant_id=tenant.id,
                assignment_id=assignment.id,
                class_id=klass.id,
                student_id=student.id,
                status=SubmissionStatus.IN_PROGRESS,
            )
            session.add(submission)
            await session.flush()
            session.add_all(
                [
                    SubmissionAnswer(
                        tenant_id=tenant.id,
                        submission_id=submission.id,
                        question_id=single.id,
                        choice_keys=[choice],
                    ),
                    SubmissionAnswer(
                        tenant_id=tenant.id,
                        submission_id=submission.id,
                        question_id=solve.id,
                        answer_text=f"学生{index}的解答",
                    ),
                ]
            )
            students.append((user.id, student.id, submission.id))

    try:
        yield Env(
            tenant_id=tenant.id,
            single_id=single.id,
            solve_id=solve.id,
            assignment_id=assignment.id,
            students=tuple(students),
        )
    finally:
        async with committed_engine.connect() as connection:
            await connection.execution_options(isolation_level="AUTOCOMMIT")
            for statement in _CLEANUP:
                await connection.execute(statement, {"tid": tenant.id})
            await connection.execute(text("DELETE FROM users WHERE id = ANY(:ids)"), {"ids": user_ids})


async def _submit(engine: AsyncEngine, ctx: TenantContext, submission_id: UUID) -> object:
    async with AsyncSession(engine, expire_on_commit=False) as session, session.begin():
        return await submit_submission(session, ctx=ctx, submission_id=submission_id, now=now())


async def test_two_students_submitting_concurrently_do_not_interfere(
    committed_engine: AsyncEngine, env: Env
) -> None:
    await asyncio.gather(
        *(_submit(committed_engine, env.ctx(index), env.students[index][2]) for index in range(2))
    )
    async with AsyncSession(committed_engine) as session:
        for index, expected in enumerate((Decimal("4"), Decimal("0"))):
            submission_id = env.students[index][2]
            submission = (
                await session.execute(select(Submission).where(Submission.id == submission_id))
            ).scalar_one()
            assert submission.status is SubmissionStatus.AI_GRADING
            assert Decimal(submission.total_score) == expected
            [score] = (
                (
                    await session.execute(
                        select(SubmissionScore).where(SubmissionScore.submission_id == submission_id)
                    )
                )
                .scalars()
                .all()
            )
            assert score.question_id == env.single_id and Decimal(score.score) == expected
            assert score.graded_by is GradedBy.AUTO
            [run] = (
                (await session.execute(select(GradingRun).where(GradingRun.submission_id == submission_id)))
                .scalars()
                .all()
            )
            assert run.status is ExtractionRunStatus.QUEUED
            assert run.idempotency_key == f"{submission_id}:grade-v1"


async def test_same_submission_submitted_twice_concurrently_succeeds_once(
    committed_engine: AsyncEngine, env: Env
) -> None:
    ctx, submission_id = env.ctx(0), env.students[0][2]
    async with AsyncSession(committed_engine, expire_on_commit=False) as first:
        async with first.begin():
            await submit_submission(first, ctx=ctx, submission_id=submission_id, now=now())
            # 第一个事务还持着行锁：第二个请求必须在 FOR UPDATE 上等着，而不是看到旧状态照样判一遍。
            second = asyncio.create_task(_submit(committed_engine, ctx, submission_id))
            await asyncio.sleep(0.5)
            assert not second.done()
        with pytest.raises(ResourceNotWritableError):
            await second

    async with AsyncSession(committed_engine) as session:
        runs = (
            await session.execute(
                select(func.count()).select_from(GradingRun).where(GradingRun.submission_id == submission_id)
            )
        ).scalar_one()
        scores = (
            await session.execute(
                select(func.count())
                .select_from(SubmissionScore)
                .where(SubmissionScore.submission_id == submission_id)
            )
        ).scalar_one()
    assert runs == 1 and scores == 1


async def test_student_cannot_load_another_students_submission(
    committed_engine: AsyncEngine, env: Env
) -> None:
    async with AsyncSession(committed_engine) as session:
        with pytest.raises(NotFoundError):
            await answers_repository.load_my_submission(
                session,
                tenant_id=env.tenant_id,
                student_id=env.students[1][1],
                submission_id=env.students[0][2],
            )
        with pytest.raises(NotFoundError):
            await submit_submission(session, ctx=env.ctx(1), submission_id=env.students[0][2], now=now())
        mine = await answers_repository.load_my_submission(
            session, tenant_id=env.tenant_id, student_id=env.students[0][1], submission_id=env.students[0][2]
        )
        assert mine.submission.student_id == env.students[0][1]


async def test_list_counts_answered_questions_on_postgres(committed_engine: AsyncEngine, env: Env) -> None:
    """``answeredCount`` 的数组长度在 PostgreSQL 编译成 ``cardinality``（api 测试的 SQLite 走
    ``json_array_length``）：空数组 / 只含空白的文字不算，只算自己的提交。
    """
    submission_id = env.students[1][2]
    async with AsyncSession(committed_engine) as session, session.begin():
        await session.execute(
            update(SubmissionAnswer)
            .where(
                SubmissionAnswer.submission_id == submission_id, SubmissionAnswer.question_id == env.single_id
            )
            .values(choice_keys=[], image_keys=[])
        )
        await session.execute(
            update(SubmissionAnswer)
            .where(
                SubmissionAnswer.submission_id == submission_id, SubmissionAnswer.question_id == env.solve_id
            )
            .values(answer_text="   ", image_keys=[f"submissions/{submission_id}/{env.solve_id}/0.jpg"])
        )
    async with AsyncSession(committed_engine) as session:
        for index, expected in ((0, 2), (1, 1)):
            [row] = await answers_repository.list_my_submissions(
                session, tenant_id=env.tenant_id, student_id=env.students[index][1]
            )
            assert row.record.submission.id == env.students[index][2]
            assert (row.question_count, row.answered_count) == (2, expected)
