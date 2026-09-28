"""批改台 / 报表 api 测试（``test_grading_review`` / ``test_assignment_report``）共用的造数据辅助。

作业与提交沿用 ``_student_env.make_homework``；这里补上批改台才需要的几样：直接往库里写评分行（客观题
``auto`` 已确认、自动给分 ``ai`` 未确认……各种组合）、改提交状态、再多加几名同班学生的提交、种一条批改运行。
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal
from typing import Any
from uuid import UUID

from sqlalchemy import update

from jianti_adapters.db.enums import ExtractionRunStatus, GradedBy, SubmissionStatus
from jianti_adapters.db.models.teaching import (
    ClassStudent,
    GradingRun,
    Student,
    Submission,
    SubmissionScore,
    TeachingClass,
)
from jianti_core.time import now
from jianti_domains.teaching.grading import grading_idempotency_key
from tests.api._student_env import Homework, SessionFactory


async def put_score(
    session_factory: SessionFactory,
    *,
    tenant_id: UUID,
    submission_id: UUID,
    question_id: UUID,
    score: Decimal | None,
    graded_by: GradedBy,
    confirmed: bool,
    ai_score: Decimal | None = None,
    ai_comment: str | None = None,
    ai_confidence: Decimal | None = None,
    ai_key_points: list[dict[str, Any]] | None = None,
    comment: str = "",
) -> None:
    async with session_factory() as session:
        session.add(
            SubmissionScore(
                tenant_id=tenant_id,
                submission_id=submission_id,
                question_id=question_id,
                score=score,
                graded_by=graded_by,
                ai_score=ai_score,
                ai_comment=ai_comment,
                ai_confidence=ai_confidence,
                ai_key_points=ai_key_points,
                confirmed_at=now() if confirmed else None,
                comment=comment,
            )
        )
        await session.commit()


async def put_ai_score(
    session_factory: SessionFactory,
    *,
    tenant_id: UUID,
    submission_id: UUID,
    question_id: UUID,
    ai_score: Decimal,
    confidence: Decimal = Decimal("0.9"),
    ai_comment: str = "思路正确，计算有误",
) -> None:
    """自动给分的结果：``score = ai_score``、``graded_by = ai``、未确认（R2）。"""
    await put_score(
        session_factory,
        tenant_id=tenant_id,
        submission_id=submission_id,
        question_id=question_id,
        score=ai_score,
        graded_by=GradedBy.AI,
        confirmed=False,
        ai_score=ai_score,
        ai_comment=ai_comment,
        ai_confidence=confidence,
        ai_key_points=[{"point": "列出方程", "earned": True}, {"point": "解出结果", "earned": False}],
    )


async def set_status(
    session_factory: SessionFactory,
    submission_id: UUID,
    status: SubmissionStatus,
    *,
    total_score: Decimal | None = None,
    submitted_at: datetime | None = None,
) -> None:
    values: dict[str, Any] = {"status": status}
    if total_score is not None:
        values["total_score"] = total_score
    if submitted_at is not None:
        values["submitted_at"] = submitted_at
    async with session_factory() as session:
        await session.execute(update(Submission).where(Submission.id == submission_id).values(**values))
        await session.commit()


@dataclass(frozen=True, slots=True)
class ExtraStudent:
    student_id: UUID
    submission_id: UUID


async def add_student_submission(
    session_factory: SessionFactory,
    homework: Homework,
    klass: TeachingClass,
    *,
    student_no: str,
    name: str,
    status: SubmissionStatus = SubmissionStatus.ASSIGNED,
) -> ExtraStudent:
    """在 ``klass`` 里再加一名（没关联账号的）学生，并给他在这份作业里建一份提交。"""
    async with session_factory() as session:
        student = Student(tenant_id=klass.tenant_id, student_no=student_no, name=name)
        session.add(student)
        await session.flush()
        session.add(ClassStudent(tenant_id=klass.tenant_id, class_id=klass.id, student_id=student.id))
        submission = Submission(
            tenant_id=klass.tenant_id,
            assignment_id=homework.assignment_id,
            class_id=klass.id,
            student_id=student.id,
            status=status,
        )
        session.add(submission)
        await session.commit()
        return ExtraStudent(student_id=student.id, submission_id=submission.id)


async def put_grading_run(
    session_factory: SessionFactory,
    *,
    tenant_id: UUID,
    submission_id: UUID,
    status: ExtractionRunStatus,
    attempt: int = 5,
    error: str | None = "模型输出无法解析",
    error_code: str | None = "grading_output_invalid",
) -> UUID:
    async with session_factory() as session:
        run = GradingRun(
            tenant_id=tenant_id,
            submission_id=submission_id,
            status=status,
            attempt=attempt,
            idempotency_key=grading_idempotency_key(submission_id),
            error=error,
            error_code=error_code,
            finished_at=now() if status is ExtractionRunStatus.FAILED else None,
        )
        session.add(run)
        await session.commit()
        return run.id
