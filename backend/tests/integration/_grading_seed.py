"""批改队列集成测试（``test_grading_lease.py`` / ``test_grading_dispatch.py``）共用的造数。

``grading_runs`` 挂在一份提交上，提交又要作业、试卷、班级、学生四张表各一行——``_seed.SeedFactory`` 没有这些
（13 阶段的多个并行任务各自造数，不往共享工厂里挤），这里单独一份。每个函数只 ``flush`` 不 ``commit``，
事务边界交给调用方：``db_session`` 下随测试回滚；``committed_engine`` 下由调用方 ``session.begin()`` 提交，
再用 ``delete_teaching_rows`` 在测试的 ``finally`` 里清掉（必须早于 ``committed_tenant`` 的 teardown——
``assignments.paper_id`` 对 ``papers`` 是 RESTRICT，而那份 teardown 只认识 08~12 阶段的表）。
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import Any
from uuid import UUID, uuid4

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession

from jianti_adapters.db.models import (
    Assignment,
    GradingRun,
    Paper,
    Student,
    Submission,
    TeachingClass,
    Tenant,
)


@dataclass(frozen=True, slots=True)
class SeededRun:
    run: GradingRun
    submission: Submission


async def grading_run(
    session: AsyncSession,
    tenant: Tenant,
    *,
    submission_status: str = "ai_grading",
    queued_at: datetime | None = None,
    **run_overrides: Any,
) -> SeededRun:
    """一份 ``ai_grading`` 提交 + 它的一条批改运行（默认 ``queued``、``attempt = 0``）。

    每次调用都新建作业 / 班级 / 学生，保证 ``uq_submissions_assignment_id_student_id`` 不撞。
    """
    paper = Paper(tenant_id=tenant.id, title="批改队列测试卷", settings={})
    session.add(paper)
    await session.flush()
    assignment = Assignment(
        tenant_id=tenant.id,
        paper_id=paper.id,
        title="批改队列测试作业",
        assignment_code=uuid4().hex[:8].upper(),
    )
    klass = TeachingClass(
        tenant_id=tenant.id, name=f"班{uuid4().hex[:6]}", grade="七年级", school_year="2026"
    )
    student = Student(tenant_id=tenant.id, student_no=f"S{uuid4().hex[:8]}", name="批改队列测试学生")
    session.add_all([assignment, klass, student])
    await session.flush()
    submission = Submission(
        tenant_id=tenant.id,
        assignment_id=assignment.id,
        class_id=klass.id,
        student_id=student.id,
        status=submission_status,
    )
    session.add(submission)
    await session.flush()
    run_fields: dict[str, Any] = {
        "tenant_id": tenant.id,
        "submission_id": submission.id,
        "status": "queued",
        "attempt": 0,
        "idempotency_key": f"{submission.id}:grade-v1",
    }
    if queued_at is not None:
        run_fields["queued_at"] = queued_at
    run_fields.update(run_overrides)
    run = GradingRun(**run_fields)
    session.add(run)
    await session.flush()
    return SeededRun(run=run, submission=submission)


#: 按 FK 依赖顺序（grading_runs 随 submissions CASCADE，这里显式先删更清楚）。静态字面量，不拼表名。
_CLEANUP_SQL = (
    text("DELETE FROM grading_runs WHERE tenant_id = ANY(:ids)"),
    text("DELETE FROM submissions WHERE tenant_id = ANY(:ids)"),
    text("DELETE FROM assignments WHERE tenant_id = ANY(:ids)"),
    text("DELETE FROM students WHERE tenant_id = ANY(:ids)"),
    text("DELETE FROM teaching_classes WHERE tenant_id = ANY(:ids)"),
)


async def delete_teaching_rows(connection: AsyncConnection, tenant_ids: list[UUID]) -> None:
    """``committed_engine`` 测试的收尾：删掉本文件造出来的教学表行。

    试卷与租户由 ``committed_tenant`` 的 teardown 删。
    """
    for statement in _CLEANUP_SQL:
        await connection.execute(statement, {"ids": tenant_ids})
