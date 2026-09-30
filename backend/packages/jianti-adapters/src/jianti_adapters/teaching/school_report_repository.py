"""学校级报表的取数（阶段 14 Wave C · C4）。

算术在 ``jianti_domains.teaching.school_reports``；这里只按口径取数，**每条查询都限定在 ``tenant_id``**
（含连接进来的 ``submission_scores``/``assignment_items``/``students`` 等，防御性地各自再限一次）。

口径：

- 时间范围一律按 ``assignments.created_at``（``since`` 含、``until`` 含）；
  教师使用情况按各自表的 ``created_at``。
- ``assigned`` = 范围内作业的全部提交；``submitted`` = ``SUBMITTED_STATUSES``；
  ``graded`` = ``GRADED_STATUSES``
  （``reviewed``/``published``，同 13 的班级报表）。
- 得分逐题夹在 ``[0, 题满分]``（同 ``analytics._clamped``），没有评分行的题按 0 计；
  ``maximum`` = 作业各题满分之和。
- 知识点取作业快照 ``assignment_items.snapshot.tags``，布置后题库改标签不影响报表。
- 分数 SQL 聚合：SQLite（api 测试）里 ``Numeric`` 聚合走 float，统一经 ``_dec`` 收成两位小数的 ``Decimal``。
"""

from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal
from typing import Any
from uuid import UUID

from sqlalchemy import ColumnElement, Select, and_, case, distinct, exists, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.bank.question_groups import card_condition, in_bank_condition
from jianti_adapters.db.enums import MembershipRole
from jianti_adapters.db.models.bank import Question
from jianti_adapters.db.models.billing import UsageRecord
from jianti_adapters.db.models.identity import TenantMember, User
from jianti_adapters.db.models.ingestion import Document
from jianti_adapters.db.models.papers import Paper
from jianti_adapters.db.models.teaching import (
    Assignment,
    AssignmentClass,
    AssignmentItem,
    ClassStudent,
    Submission,
    SubmissionScore,
    TeachingClass,
)
from jianti_adapters.teaching.report_repository import GRADED_STATUSES
from jianti_domains.bank.variations import GENERATED_DOCUMENT_MIME
from jianti_domains.enums import AssignmentStatus
from jianti_domains.teaching.school_reports import SUBMITTED_STATUSES, CellScore, GradedTotal

_CENT = Decimal("0.01")
_ZERO = Decimal("0")


def _dec(value: Any) -> Decimal:
    """SQL 聚合值 → 两位小数 ``Decimal``（PG 给 ``Decimal``，SQLite 给 float/int）。"""
    if value is None:
        return _ZERO
    return Decimal(str(value)).quantize(_CENT)


def _tags(snapshot: object) -> tuple[str, ...]:
    raw = snapshot.get("tags") if isinstance(snapshot, dict) else None
    if not isinstance(raw, list):
        return ()
    return tuple(dict.fromkeys(tag for tag in raw if isinstance(tag, str) and tag))


def _assignment_scope(
    tenant_id: UUID, since: datetime | None, until: datetime | None
) -> list[ColumnElement[bool]]:
    conditions: list[ColumnElement[bool]] = [Assignment.tenant_id == tenant_id]
    if since is not None:
        conditions.append(Assignment.created_at >= since)
    if until is not None:
        conditions.append(Assignment.created_at <= until)
    return conditions


def _clamped_score() -> ColumnElement[Any]:
    """``min(max_score, max(0, score))``；分或题缺失 → 0。可移植（不用 ``LEAST``/``GREATEST``）。"""
    return case(
        (SubmissionScore.score.is_(None), 0),
        (AssignmentItem.max_score.is_(None), 0),
        (SubmissionScore.score < 0, 0),
        (SubmissionScore.score > AssignmentItem.max_score, AssignmentItem.max_score),
        else_=SubmissionScore.score,
    )


# ── 提交计数 ────────────────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class SubmissionCounts:
    assigned: int = 0
    submitted: int = 0
    graded: int = 0


def _count_columns() -> tuple[ColumnElement[Any], ColumnElement[Any], ColumnElement[Any]]:
    return (
        func.count(Submission.id),
        func.coalesce(func.sum(case((Submission.status.in_(SUBMITTED_STATUSES), 1), else_=0)), 0),
        func.coalesce(func.sum(case((Submission.status.in_(GRADED_STATUSES), 1), else_=0)), 0),
    )


async def count_assignments(
    session: AsyncSession, *, tenant_id: UUID, since: datetime | None, until: datetime | None
) -> int:
    stmt = select(func.count()).select_from(Assignment).where(*_assignment_scope(tenant_id, since, until))
    return int((await session.execute(stmt)).scalar_one())


async def submission_counts(
    session: AsyncSession, *, tenant_id: UUID, since: datetime | None, until: datetime | None
) -> SubmissionCounts:
    stmt = (
        select(*_count_columns())
        .select_from(Submission)
        .join(Assignment, Assignment.id == Submission.assignment_id)
        .where(Submission.tenant_id == tenant_id, *_assignment_scope(tenant_id, since, until))
    )
    assigned, submitted, graded = (await session.execute(stmt)).one()
    return SubmissionCounts(assigned=int(assigned), submitted=int(submitted), graded=int(graded))


async def submission_counts_by_class(
    session: AsyncSession, *, tenant_id: UUID, since: datetime | None, until: datetime | None
) -> dict[UUID, SubmissionCounts]:
    stmt = (
        select(Submission.class_id, *_count_columns())
        .select_from(Submission)
        .join(Assignment, Assignment.id == Submission.assignment_id)
        .where(Submission.tenant_id == tenant_id, *_assignment_scope(tenant_id, since, until))
        .group_by(Submission.class_id)
    )
    return {
        class_id: SubmissionCounts(assigned=int(a), submitted=int(s), graded=int(g))
        for class_id, a, s, g in (await session.execute(stmt)).all()
    }


# ── 已评得分 ────────────────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class ClassedTotal:
    class_id: UUID
    total: GradedTotal


async def graded_totals(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    since: datetime | None,
    until: datetime | None,
    class_id: UUID | None = None,
) -> list[ClassedTotal]:
    """每份已评提交一行：(所在班, 得分合计, 作业满分)。"""
    maximums = dict(
        (
            await session.execute(
                select(AssignmentItem.assignment_id, func.sum(AssignmentItem.max_score))
                .join(Assignment, Assignment.id == AssignmentItem.assignment_id)
                .where(AssignmentItem.tenant_id == tenant_id, *_assignment_scope(tenant_id, since, until))
                .group_by(AssignmentItem.assignment_id)
            )
        ).all()
    )
    stmt = (
        select(
            Submission.class_id,
            Submission.assignment_id,
            func.coalesce(func.sum(_clamped_score()), 0),
        )
        .select_from(Submission)
        .join(Assignment, Assignment.id == Submission.assignment_id)
        .outerjoin(
            SubmissionScore,
            and_(
                SubmissionScore.submission_id == Submission.id,
                SubmissionScore.tenant_id == tenant_id,
            ),
        )
        .outerjoin(
            AssignmentItem,
            and_(
                AssignmentItem.assignment_id == Submission.assignment_id,
                AssignmentItem.question_id == SubmissionScore.question_id,
                AssignmentItem.tenant_id == tenant_id,
            ),
        )
        .where(
            Submission.tenant_id == tenant_id,
            Submission.status.in_(GRADED_STATUSES),
            *_assignment_scope(tenant_id, since, until),
        )
        .group_by(Submission.id, Submission.class_id, Submission.assignment_id)
    )
    if class_id is not None:
        stmt = stmt.where(Submission.class_id == class_id)
    return [
        ClassedTotal(
            class_id=cls,
            total=GradedTotal(earned=_dec(earned), maximum=_dec(maximums.get(assignment_id))),
        )
        for cls, assignment_id, earned in (await session.execute(stmt)).all()
    ]


async def mastery_cells(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    since: datetime | None,
    until: datetime | None,
    class_id: UUID | None = None,
) -> list[CellScore]:
    """(班 × 作业 × 题) 格子：``earned`` = 已评提交该题夹住的得分和，``maximum`` = 题满分 × 已评份数。"""
    graded_base: list[ColumnElement[bool]] = [
        Submission.tenant_id == tenant_id,
        Submission.status.in_(GRADED_STATUSES),
        *_assignment_scope(tenant_id, since, until),
    ]
    if class_id is not None:
        graded_base.append(Submission.class_id == class_id)

    graded_counts: dict[tuple[UUID, UUID], int] = {
        (cls, assignment_id): int(count)
        for cls, assignment_id, count in (
            await session.execute(
                select(Submission.class_id, Submission.assignment_id, func.count(Submission.id))
                .join(Assignment, Assignment.id == Submission.assignment_id)
                .where(*graded_base)
                .group_by(Submission.class_id, Submission.assignment_id)
            )
        ).all()
    }
    if not graded_counts:
        return []

    earned_rows = (
        await session.execute(
            select(
                Submission.class_id,
                Submission.assignment_id,
                SubmissionScore.question_id,
                func.sum(_clamped_score()),
            )
            .select_from(Submission)
            .join(Assignment, Assignment.id == Submission.assignment_id)
            .join(
                SubmissionScore,
                and_(SubmissionScore.submission_id == Submission.id, SubmissionScore.tenant_id == tenant_id),
            )
            .join(
                AssignmentItem,
                and_(
                    AssignmentItem.assignment_id == Submission.assignment_id,
                    AssignmentItem.question_id == SubmissionScore.question_id,
                    AssignmentItem.tenant_id == tenant_id,
                ),
            )
            .where(*graded_base)
            .group_by(Submission.class_id, Submission.assignment_id, SubmissionScore.question_id)
        )
    ).all()
    earned: dict[tuple[UUID, UUID, UUID], Decimal] = {
        (cls, assignment_id, question_id): _dec(total)
        for cls, assignment_id, question_id, total in earned_rows
    }

    assignment_ids = {assignment_id for _, assignment_id in graded_counts}
    items_by_assignment: dict[UUID, list[tuple[UUID, Decimal, tuple[str, ...]]]] = defaultdict(list)
    for assignment_id, question_id, max_score, snapshot in (
        await session.execute(
            select(
                AssignmentItem.assignment_id,
                AssignmentItem.question_id,
                AssignmentItem.max_score,
                AssignmentItem.snapshot,
            ).where(AssignmentItem.tenant_id == tenant_id, AssignmentItem.assignment_id.in_(assignment_ids))
        )
    ).all():
        items_by_assignment[assignment_id].append((question_id, _dec(max_score), _tags(snapshot)))

    cells: list[CellScore] = []
    for (cls, assignment_id), count in graded_counts.items():
        for question_id, max_score, tags in items_by_assignment.get(assignment_id, ()):
            cells.append(
                CellScore(
                    class_id=cls,
                    tags=tags,
                    earned=earned.get((cls, assignment_id, question_id), _ZERO),
                    maximum=max_score * count,
                )
            )
    return cells


# ── 班级 ────────────────────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class ClassInfo:
    id: UUID
    name: str
    grade: str
    archived: bool
    student_count: int
    assignment_count: int


async def list_classes(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    since: datetime | None,
    until: datetime | None,
    class_id: UUID | None = None,
) -> list[ClassInfo]:
    stmt = select(TeachingClass).where(TeachingClass.tenant_id == tenant_id)
    if class_id is not None:
        stmt = stmt.where(TeachingClass.id == class_id)
    classes = (await session.execute(stmt.order_by(TeachingClass.name, TeachingClass.id))).scalars().all()
    if not classes:
        return []
    students: dict[UUID, int] = dict(
        (
            await session.execute(
                select(ClassStudent.class_id, func.count())
                .where(ClassStudent.tenant_id == tenant_id)
                .group_by(ClassStudent.class_id)
            )
        )
        .tuples()
        .all()
    )
    assignments: dict[UUID, int] = dict(
        (
            await session.execute(
                select(AssignmentClass.class_id, func.count(distinct(AssignmentClass.assignment_id)))
                .join(Assignment, Assignment.id == AssignmentClass.assignment_id)
                .where(AssignmentClass.tenant_id == tenant_id, *_assignment_scope(tenant_id, since, until))
                .group_by(AssignmentClass.class_id)
            )
        )
        .tuples()
        .all()
    )
    return [
        ClassInfo(
            id=klass.id,
            name=klass.name,
            grade=klass.grade,
            archived=klass.archived,
            student_count=int(students.get(klass.id, 0)),
            assignment_count=int(assignments.get(klass.id, 0)),
        )
        for klass in classes
    ]


# ── 作业列表 ────────────────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class AssignmentListRow:
    id: UUID
    title: str
    status: AssignmentStatus
    due_at: datetime | None
    created_at: datetime
    teacher_id: UUID | None
    teacher_name: str | None
    classes: tuple[tuple[UUID, str], ...]
    counts: SubmissionCounts


async def list_assignments(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    class_id: UUID | None,
    teacher_id: UUID | None,
    since: datetime | None,
    until: datetime | None,
    limit: int,
    offset: int,
) -> tuple[list[AssignmentListRow], int]:
    conditions = _assignment_scope(tenant_id, since, until)
    if teacher_id is not None:
        conditions.append(Assignment.created_by == teacher_id)
    if class_id is not None:
        conditions.append(
            exists(
                select(AssignmentClass.assignment_id).where(
                    AssignmentClass.tenant_id == tenant_id,
                    AssignmentClass.assignment_id == Assignment.id,
                    AssignmentClass.class_id == class_id,
                )
            )
        )
    total = int(
        (await session.execute(select(func.count()).select_from(Assignment).where(*conditions))).scalar_one()
    )
    page: Select[Any] = (
        select(Assignment, User.display_name)
        .outerjoin(User, User.id == Assignment.created_by)
        .where(*conditions)
        .order_by(Assignment.created_at.desc(), Assignment.id)
        .limit(limit)
        .offset(offset)
    )
    rows = (await session.execute(page)).all()
    if not rows:
        return [], total
    ids = [assignment.id for assignment, _ in rows]
    counts = {
        assignment_id: SubmissionCounts(assigned=int(a), submitted=int(s), graded=int(g))
        for assignment_id, a, s, g in (
            await session.execute(
                select(Submission.assignment_id, *_count_columns())
                .where(Submission.tenant_id == tenant_id, Submission.assignment_id.in_(ids))
                .group_by(Submission.assignment_id)
            )
        ).all()
    }
    class_names: dict[UUID, list[tuple[UUID, str]]] = defaultdict(list)
    for assignment_id, cls_id, name in (
        await session.execute(
            select(AssignmentClass.assignment_id, TeachingClass.id, TeachingClass.name)
            .join(TeachingClass, TeachingClass.id == AssignmentClass.class_id)
            .where(AssignmentClass.tenant_id == tenant_id, AssignmentClass.assignment_id.in_(ids))
            .order_by(TeachingClass.name, TeachingClass.id)
        )
    ).all():
        class_names[assignment_id].append((cls_id, name))
    return (
        [
            AssignmentListRow(
                id=assignment.id,
                title=assignment.title,
                status=assignment.status,
                due_at=assignment.due_at,
                created_at=assignment.created_at,
                teacher_id=assignment.created_by,
                teacher_name=teacher_name,
                classes=tuple(class_names.get(assignment.id, ())),
                counts=counts.get(assignment.id, SubmissionCounts()),
            )
            for assignment, teacher_name in rows
        ],
        total,
    )


# ── 教师使用情况 ────────────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class TeacherUsage:
    user_id: UUID
    display_name: str
    role: MembershipRole
    status: str
    uploads: int
    banked_questions: int
    papers: int
    assignments: int
    model_calls: int
    #: 该期间有单价的调用的花费合计；没有任何带价调用 → ``None``。
    cost_cny: Decimal | None


def _between(column: Any, since: datetime | None, until: datetime | None) -> list[ColumnElement[bool]]:
    conditions: list[ColumnElement[bool]] = []
    if since is not None:
        conditions.append(column >= since)
    if until is not None:
        conditions.append(column <= until)
    return conditions


async def teacher_usage(
    session: AsyncSession, *, tenant_id: UUID, since: datetime | None, until: datetime | None
) -> list[TeacherUsage]:
    """本校教师（含校管：校管也能上传、组卷）的使用量，按姓名排序。"""
    members = (
        await session.execute(
            select(TenantMember.user_id, User.display_name, TenantMember.role, TenantMember.status)
            .join(User, User.id == TenantMember.user_id)
            .where(
                TenantMember.tenant_id == tenant_id,
                TenantMember.role.in_((MembershipRole.TEACHER, MembershipRole.SCHOOL_ADMIN)),
            )
            .order_by(User.display_name, User.id)
        )
    ).all()
    if not members:
        return []

    async def grouped(stmt: Select[Any]) -> dict[UUID, int]:
        return {user_id: int(count) for user_id, count in (await session.execute(stmt)).all() if user_id}

    uploads = await grouped(
        select(Document.created_by, func.count())
        .where(
            Document.tenant_id == tenant_id,
            Document.mime_type != GENERATED_DOCUMENT_MIME,
            *_between(Document.created_at, since, until),
        )
        .group_by(Document.created_by)
    )
    # 有效创建者 = COALESCE(questions.created_by, documents.created_by)；在题库里 = approved 且文档 complete；
    # 只数卡片（合并组只算主版本），与题库检索同一口径。
    creator = func.coalesce(Question.created_by, Document.created_by)
    banked = await grouped(
        select(creator, func.count())
        .select_from(Question)
        .join(Document, Document.id == Question.document_id)
        .where(
            Question.tenant_id == tenant_id,
            in_bank_condition(),
            card_condition(),
            *_between(Question.created_at, since, until),
        )
        .group_by(creator)
    )
    papers = await grouped(
        select(Paper.created_by, func.count())
        .where(Paper.tenant_id == tenant_id, *_between(Paper.created_at, since, until))
        .group_by(Paper.created_by)
    )
    assigned = await grouped(
        select(Assignment.created_by, func.count())
        .where(*_assignment_scope(tenant_id, since, until))
        .group_by(Assignment.created_by)
    )
    usage = {
        user_id: (int(calls), None if cost is None else Decimal(str(cost)))
        for user_id, calls, cost in (
            await session.execute(
                select(UsageRecord.user_id, func.count(), func.sum(UsageRecord.cost_cny))
                .where(UsageRecord.tenant_id == tenant_id, *_between(UsageRecord.created_at, since, until))
                .group_by(UsageRecord.user_id)
            )
        ).all()
        if user_id
    }
    return [
        TeacherUsage(
            user_id=user_id,
            display_name=display_name,
            role=role,
            status=str(status),
            uploads=uploads.get(user_id, 0),
            banked_questions=banked.get(user_id, 0),
            papers=papers.get(user_id, 0),
            assignments=assigned.get(user_id, 0),
            model_calls=usage.get(user_id, (0, None))[0],
            cost_cny=usage.get(user_id, (0, None))[1],
        )
        for user_id, display_name, role, status in members
    ]


__all__ = [
    "AssignmentListRow",
    "ClassInfo",
    "ClassedTotal",
    "SubmissionCounts",
    "TeacherUsage",
    "count_assignments",
    "graded_totals",
    "list_assignments",
    "list_classes",
    "mastery_cells",
    "submission_counts",
    "submission_counts_by_class",
    "teacher_usage",
]
