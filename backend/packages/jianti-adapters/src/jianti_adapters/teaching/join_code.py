"""学生凭作业码领作业（追加需求）：只拿这一份，不进班级；教师可随时关闭。

码只在**本租户**里查，且必须同时满足「教师开着（``join_code_enabled``）」「作业进行中（``active``）」，
否则一律 ``AssignmentCodeInvalidError``（404，不区分原因）。已经有这份作业的提交（被教师按班级布置到、
或者之前领过）就原样返回，幂等。新提交挂在作业的第一个班下（``submissions.class_id`` 非空）——优先
学生自己所在的班，否则取班名最靠前的那个；学生**不会**因此加入这个班。
"""

from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID, uuid4

from sqlalchemy import insert, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models.teaching import (
    Assignment,
    AssignmentClass,
    ClassStudent,
    Submission,
    TeachingClass,
)
from jianti_core.errors import AssignmentCodeInvalidError
from jianti_core.time import now
from jianti_domains.enums import AssignmentStatus, SubmissionStatus
from jianti_domains.teaching.codes import normalize_assignment_code


@dataclass(frozen=True, slots=True)
class JoinResult:
    submission_id: UUID
    assignment_id: UUID
    title: str
    already_joined: bool


async def join_by_code(session: AsyncSession, *, tenant_id: UUID, student_id: UUID, code: str) -> JoinResult:
    normalized = normalize_assignment_code(code)
    assignment = (
        await session.execute(
            select(Assignment).where(
                Assignment.tenant_id == tenant_id, Assignment.assignment_code == normalized
            )
        )
    ).scalar_one_or_none()
    if (
        assignment is None
        or not assignment.join_code_enabled
        or assignment.status is not AssignmentStatus.ACTIVE
    ):
        raise AssignmentCodeInvalidError()

    existing = await _submission_id(session, assignment.id, student_id)
    if existing is not None:
        return JoinResult(existing, assignment.id, assignment.title, True)

    class_id = await _pick_class(session, tenant_id, assignment.id, student_id)
    submission_id = uuid4()
    nested = await session.begin_nested()
    try:
        await session.execute(
            insert(Submission).values(
                id=submission_id,
                tenant_id=tenant_id,
                assignment_id=assignment.id,
                class_id=class_id,
                student_id=student_id,
                status=SubmissionStatus.ASSIGNED,
                teacher_comment="",
                updated_at=now(),
            )
        )
    except IntegrityError:
        # 同一名学生并发领同一份作业：唯一约束兜底，回滚到 SAVEPOINT 后读已有的那条。
        await nested.rollback()
        existing = await _submission_id(session, assignment.id, student_id)
        if existing is None:
            raise
        return JoinResult(existing, assignment.id, assignment.title, True)
    await nested.commit()
    return JoinResult(submission_id, assignment.id, assignment.title, False)


async def _submission_id(session: AsyncSession, assignment_id: UUID, student_id: UUID) -> UUID | None:
    return (
        await session.execute(
            select(Submission.id).where(
                Submission.assignment_id == assignment_id, Submission.student_id == student_id
            )
        )
    ).scalar_one_or_none()


async def _pick_class(session: AsyncSession, tenant_id: UUID, assignment_id: UUID, student_id: UUID) -> UUID:
    rows = (
        await session.execute(
            select(AssignmentClass.class_id, ClassStudent.student_id)
            .join(TeachingClass, TeachingClass.id == AssignmentClass.class_id)
            .outerjoin(
                ClassStudent,
                (ClassStudent.class_id == AssignmentClass.class_id) & (ClassStudent.student_id == student_id),
            )
            .where(AssignmentClass.tenant_id == tenant_id, AssignmentClass.assignment_id == assignment_id)
            .order_by(TeachingClass.name)
        )
    ).all()
    if not rows:
        raise AssignmentCodeInvalidError()
    for class_id, member in rows:
        if member is not None:
            return UUID(str(class_id))
    return UUID(str(rows[0][0]))
