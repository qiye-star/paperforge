"""班级报表的取数（docs/plan/13 Task 7，R21/R23）。

算法在 ``jianti_domains.teaching.analytics.build_report``；这里只负责按口径取数：

- **可见范围**由调用方算好传进来（``class_ids``）：教师 = 作业的班 ∩ 任教班级，学校管理员 = 作业的全部班
  （``access.can_view_report``）；可再按 ``classId`` 缩到一个班。
- ``assigned_count`` = 范围内的全部提交（含没交的）；参与统计的只有 ``reviewed`` + ``published``（旧系统的
  「已评分」）。
- 题目与知识点取自作业快照（``assignment_items.snapshot.tags``）——布置之后题库里改了标签不影响这份作业的报表。
- 缺行 / ``score IS NULL`` 的题不进 ``scores``，由 ``build_report`` 按 0 分计
  （已评的提交按 R3 不会有这种题）。

固定四条查询，与学生数无关。
"""

from __future__ import annotations

from collections.abc import Set as AbstractSet
from decimal import Decimal
from typing import Final
from uuid import UUID

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models.teaching import (
    Assignment,
    AssignmentClass,
    Student,
    Submission,
    SubmissionScore,
)
from jianti_adapters.teaching.assignments_repository import load_items
from jianti_core.errors import NotFoundError
from jianti_domains.enums import SubmissionStatus
from jianti_domains.teaching.analytics import AssignmentReport, ReportItem, ScoredSubmission, build_report

#: 报表只统计这两态（R23）。
GRADED_STATUSES: Final = (SubmissionStatus.REVIEWED, SubmissionStatus.PUBLISHED)


async def load_assignment_classes(
    session: AsyncSession, *, tenant_id: UUID, assignment_id: UUID
) -> tuple[Assignment, frozenset[UUID]]:
    """本租户的作业与它布置到的全部班级；不存在 / 跨租户 → ``NotFoundError``。可见与否由调用方判。"""
    assignment = (
        await session.execute(
            select(Assignment).where(Assignment.tenant_id == tenant_id, Assignment.id == assignment_id)
        )
    ).scalar_one_or_none()
    if assignment is None:
        raise NotFoundError()
    class_ids = frozenset(
        (
            await session.execute(
                select(AssignmentClass.class_id).where(
                    AssignmentClass.tenant_id == tenant_id, AssignmentClass.assignment_id == assignment_id
                )
            )
        ).scalars()
    )
    return assignment, class_ids


def _tags(snapshot: object) -> tuple[str, ...]:
    raw = snapshot.get("tags") if isinstance(snapshot, dict) else None
    if not isinstance(raw, list):
        return ()
    return tuple(dict.fromkeys(tag for tag in raw if isinstance(tag, str) and tag))


async def load_report(
    session: AsyncSession, *, assignment: Assignment, class_ids: AbstractSet[UUID]
) -> AssignmentReport:
    """``class_ids`` 范围内的报表（见模块 docstring）。"""
    items = await load_items(session, tenant_id=assignment.tenant_id, assignment_id=assignment.id)
    report_items = [
        ReportItem(
            question_id=item.question_id,
            position=item.position,
            max_score=Decimal(item.max_score),
            tags=_tags(item.snapshot),
        )
        for item in items
    ]
    if not class_ids:
        return build_report(report_items, [], assigned_count=0)
    in_scope = (
        Submission.tenant_id == assignment.tenant_id,
        Submission.assignment_id == assignment.id,
        Submission.class_id.in_(list(class_ids)),
    )
    assigned_count = int(
        (await session.execute(select(func.count()).select_from(Submission).where(*in_scope))).scalar_one()
    )
    graded = (
        await session.execute(
            select(Submission.id, Student.id, Student.name)
            .join(Student, Student.id == Submission.student_id)
            .where(*in_scope, Submission.status.in_(GRADED_STATUSES))
            .order_by(Submission.id)
        )
    ).all()
    scores: dict[UUID, dict[UUID, Decimal]] = {submission_id: {} for submission_id, _, _ in graded}
    if graded:
        rows = await session.execute(
            select(SubmissionScore.submission_id, SubmissionScore.question_id, SubmissionScore.score).where(
                SubmissionScore.submission_id.in_(list(scores)), SubmissionScore.score.is_not(None)
            )
        )
        for submission_id, question_id, score in rows.all():
            scores[submission_id][question_id] = Decimal(score)
    submissions = [
        ScoredSubmission(student_id=student_id, student_name=name, scores=scores[submission_id])
        for submission_id, student_id, name in graded
    ]
    return build_report(report_items, submissions, assigned_count=assigned_count)


__all__ = ["GRADED_STATUSES", "load_assignment_classes", "load_report"]
