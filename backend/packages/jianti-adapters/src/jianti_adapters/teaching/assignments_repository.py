"""作业的数据库读写（docs/plan/13 Task 4，R16/R18/R21）：布置、列表、详情、关闭 / 重新开放。

**布置是一个事务里的多表写入**（``create_assignment``，调用方的请求事务）：

1. 作业码在 SAVEPOINT 里插 ``assignments``：撞 ``assignment_code`` 唯一约束就回滚到
   SAVEPOINT、换码重试，最多 ``ASSIGNMENT_CODE_MAX_ATTEMPTS`` 次，仍撞抛
   ``AssignmentCodeExhaustedError``（503）。不先 SELECT 再插——「查了没有」到「插入」之间
   别的请求照样能插同一个码，唯一约束才是真正的裁判；PostgreSQL 撞约束会中止整个事务，
   SAVEPOINT 让事务回到插入之前、仍可继续。撞的若不是作业码（回查不到同码的行），原样抛出。
2. ``assignment_classes``（请求顺序）、``assignment_items``（快照，卷面题序）。
3. ``submissions``：选中班级的全部在班学生，一名学生一份（R16）——同时在几个被选班里的
   学生只挂在请求 ``classIds`` 里**最靠前**的那个班。花名册一条查询取出、在这里按班级顺序
   去重，再一次批量插入：主键是 Python 侧 ``uuid4``（``UUIDPrimaryKey`` 的决定，不依赖
   ``gen_random_uuid()``），``INSERT … SELECT`` 生成不了跨方言的 id。唯一约束
   ``uq_submissions_assignment_id_student_id`` 兜底。没关联账号的学生也建（纸质 / 教师
   手工录分，R3）。

校验（任教班级、试卷存在、空卷、缺答案确认）全部在第 1 步之前做完——任何一条不过，
事务里一行都没写。

教师可见范围（R21）：作业至少有一个班是自己任教的才可见；列表里的班级与各状态计数只算
任教班级（``class_teachers``）。每条查询都带 ``tenant_id``；跨租户 / 不存在 / 不可见一律
``NotFoundError``（404）。
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from collections.abc import Set as AbstractSet
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal
from typing import Any, Final
from uuid import UUID, uuid4

from sqlalchemy import case, exists, func, insert, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models.teaching import (
    Assignment,
    AssignmentClass,
    AssignmentItem,
    ClassStudent,
    Submission,
    TeachingClass,
)
from jianti_adapters.teaching.snapshots import AssignmentItemDraft
from jianti_core.errors import AssignmentCodeExhaustedError, NotFoundError
from jianti_domains.enums import (
    AnswerMode,
    AnswerStatus,
    AssignmentStatus,
    QuestionType,
    RetryQuestionMode,
    RetryReveal,
    SubmissionStatus,
)
from jianti_domains.teaching.codes import generate_assignment_code

#: 作业码撞唯一约束时的最多尝试次数（docs/plan/13 全局约束「冲突重试 10 次」）。
ASSIGNMENT_CODE_MAX_ATTEMPTS: Final = 10

#: 列表排序：active → draft → closed（旧 ``lib/school-workflow.ts::listAssignments``）。
_STATUS_ORDER = case(
    (Assignment.status == AssignmentStatus.ACTIVE, 0),
    (Assignment.status == AssignmentStatus.DRAFT, 1),
    else_=2,
)


# ── 预览 ─────────────────────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class AssignmentPreview:
    question_count: int
    total_score: Decimal
    #: 缺标准答案（``answer_status = missing``）的卷面题号，卷面题序。
    missing_answer_numbers: tuple[str, ...]
    #: 解答题数：布置确认框「约 N 道主观题将自动给分」（R24）。填空只在归一化对不上时才送
    #: 自动给分，事先数不出来，不计。
    subjective_count: int


def preview_items(items: Sequence[AssignmentItemDraft]) -> AssignmentPreview:
    return AssignmentPreview(
        question_count=len(items),
        total_score=sum((item.max_score for item in items), Decimal(0)),
        missing_answer_numbers=tuple(
            item.number for item in items if item.answer_status is AnswerStatus.MISSING
        ),
        subjective_count=sum(1 for item in items if item.question_type is QuestionType.ANSWER),
    )


# ── 布置 ─────────────────────────────────────────────────────────────────────


async def ensure_assignable_classes(
    session: AsyncSession, *, tenant_id: UUID, class_ids: Sequence[UUID]
) -> None:
    """目标班级都存在于本租户且未归档，否则 ``NotFoundError``（任教与否由调用方先用 ``can_assign_to`` 判）。

    归档班级不能再布置（旧系统「所选班级不存在或已归档」），与越权同一档 404。
    """
    found = set(
        (
            await session.execute(
                select(TeachingClass.id).where(
                    TeachingClass.tenant_id == tenant_id,
                    TeachingClass.id.in_(list(class_ids)),
                    TeachingClass.archived.is_(False),
                )
            )
        ).scalars()
    )
    if found != set(class_ids):
        raise NotFoundError()


async def _insert_with_fresh_code(session: AsyncSession, *, values: Mapping[str, Any]) -> str:
    """在 SAVEPOINT 里插作业行，撞作业码就换码重试（见模块文档第 1 步）。返回最终的作业码。"""
    for _ in range(ASSIGNMENT_CODE_MAX_ATTEMPTS):
        # 经模块全局名调用（不绑成默认参数），api 测试 monkeypatch 这个名字模拟撞码。
        code = generate_assignment_code()
        nested = await session.begin_nested()
        try:
            await session.execute(insert(Assignment).values(**values, assignment_code=code))
        except IntegrityError:
            await nested.rollback()
            taken = (
                await session.execute(select(exists().where(Assignment.assignment_code == code)))
            ).scalar_one()
            if not taken:
                raise
            continue
        await nested.commit()
        return code
    raise AssignmentCodeExhaustedError()


async def _roster(
    session: AsyncSession, *, tenant_id: UUID, class_ids: Sequence[UUID]
) -> list[tuple[UUID, UUID]]:
    """``(class_id, student_id)``，一名学生只取 ``class_ids`` 里最靠前的那个班（R16）。一条查询。"""
    rows = (
        await session.execute(
            select(ClassStudent.class_id, ClassStudent.student_id)
            .where(ClassStudent.tenant_id == tenant_id, ClassStudent.class_id.in_(list(class_ids)))
            .order_by(ClassStudent.student_id)
        )
    ).all()
    rank = {class_id: index for index, class_id in enumerate(class_ids)}
    chosen: dict[UUID, UUID] = {}
    for class_id, student_id in rows:
        current = chosen.get(student_id)
        if current is None or rank[class_id] < rank[current]:
            chosen[student_id] = class_id
    return [(class_id, student_id) for student_id, class_id in chosen.items()]


async def create_assignment(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    created_by: UUID | None,
    paper_id: UUID,
    title: str,
    class_ids: Sequence[UUID],
    due_at: datetime | None,
    answer_mode: AnswerMode,
    partial_credit_multiple: bool,
    items: Sequence[AssignmentItemDraft],
    now: datetime,
    retry_enabled: bool = True,
    retry_reveal: RetryReveal = RetryReveal.AFTER_PUBLISHED,
    retry_question_mode: RetryQuestionMode = RetryQuestionMode.ORIGINAL,
) -> UUID:
    """写入一份作业的全部行（模块文档 1~3 步），返回作业 id。校验由调用方先做完。"""
    assignment_id = uuid4()
    await _insert_with_fresh_code(
        session,
        values={
            "id": assignment_id,
            "tenant_id": tenant_id,
            "paper_id": paper_id,
            "title": title,
            "status": AssignmentStatus.ACTIVE,
            "answer_mode": answer_mode,
            "due_at": due_at,
            "total_score": sum((item.max_score for item in items), Decimal(0)),
            "partial_credit_multiple": partial_credit_multiple,
            "join_code_enabled": True,
            "retry_enabled": retry_enabled,
            "retry_reveal": retry_reveal,
            "retry_question_mode": retry_question_mode,
            "created_by": created_by,
            "created_at": now,
            "updated_at": now,
        },
    )
    await session.execute(
        insert(AssignmentClass),
        [
            {"tenant_id": tenant_id, "assignment_id": assignment_id, "class_id": class_id}
            for class_id in class_ids
        ],
    )
    await session.execute(
        insert(AssignmentItem),
        [
            {
                "tenant_id": tenant_id,
                "assignment_id": assignment_id,
                "question_id": item.question_id,
                "position": item.position,
                "max_score": item.max_score,
                "snapshot": item.snapshot,
            }
            for item in items
        ],
    )
    roster = await _roster(session, tenant_id=tenant_id, class_ids=class_ids)
    if roster:
        await session.execute(
            insert(Submission),
            [
                {
                    "id": uuid4(),
                    "tenant_id": tenant_id,
                    "assignment_id": assignment_id,
                    "class_id": class_id,
                    "student_id": student_id,
                    "status": SubmissionStatus.ASSIGNED,
                    "teacher_comment": "",
                    "updated_at": now,
                }
                for class_id, student_id in roster
            ],
        )
    return assignment_id


# ── 读取 ─────────────────────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class AssignmentSummary:
    assignment: Assignment
    #: 任教班级 ``(id, name)``，按班名排序。
    classes: tuple[tuple[UUID, str], ...]
    #: 任教班级下的提交按状态计数（没有的状态不出现）。
    counts: Mapping[SubmissionStatus, int]


def _visible(taught: AbstractSet[UUID]) -> Any:
    return exists().where(
        AssignmentClass.assignment_id == Assignment.id, AssignmentClass.class_id.in_(list(taught))
    )


async def load_visible_assignment(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    taught: AbstractSet[UUID],
    assignment_id: UUID,
    for_update: bool = False,
) -> Assignment:
    """本租户、至少一个班是自己任教的作业（R21）；否则 ``NotFoundError``。``for_update`` 锁作业行。"""
    if not taught:
        raise NotFoundError()
    stmt = (
        select(Assignment)
        .where(Assignment.tenant_id == tenant_id, Assignment.id == assignment_id, _visible(taught))
        .execution_options(populate_existing=True)
    )
    if for_update:
        stmt = stmt.with_for_update()
    assignment = (await session.execute(stmt)).scalar_one_or_none()
    if assignment is None:
        raise NotFoundError()
    return assignment


async def summarize_assignments(
    session: AsyncSession, *, tenant_id: UUID, taught: AbstractSet[UUID], assignments: Sequence[Assignment]
) -> list[AssignmentSummary]:
    """一批作业的任教班级与提交计数。两条查询，与作业数无关。"""
    ids = [assignment.id for assignment in assignments]
    if not ids:
        return []
    taught_ids = list(taught)
    class_rows = (
        await session.execute(
            select(AssignmentClass.assignment_id, TeachingClass.id, TeachingClass.name)
            .join(TeachingClass, TeachingClass.id == AssignmentClass.class_id)
            .where(
                AssignmentClass.tenant_id == tenant_id,
                AssignmentClass.assignment_id.in_(ids),
                AssignmentClass.class_id.in_(taught_ids),
            )
            .order_by(TeachingClass.name, TeachingClass.id)
        )
    ).all()
    count_rows = (
        await session.execute(
            select(Submission.assignment_id, Submission.status, func.count())
            .where(
                Submission.tenant_id == tenant_id,
                Submission.assignment_id.in_(ids),
                Submission.class_id.in_(taught_ids),
            )
            .group_by(Submission.assignment_id, Submission.status)
        )
    ).all()
    classes: dict[UUID, list[tuple[UUID, str]]] = {}
    for assignment_id, class_id, name in class_rows:
        classes.setdefault(assignment_id, []).append((class_id, name))
    counts: dict[UUID, dict[SubmissionStatus, int]] = {}
    for assignment_id, status, count in count_rows:
        counts.setdefault(assignment_id, {})[SubmissionStatus(status)] = int(count)
    return [
        AssignmentSummary(
            assignment=assignment,
            classes=tuple(classes.get(assignment.id, ())),
            counts=counts.get(assignment.id, {}),
        )
        for assignment in assignments
    ]


async def list_assignments(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    taught: AbstractSet[UUID],
    status: AssignmentStatus | None,
    page: int,
    page_size: int,
) -> tuple[int, list[AssignmentSummary]]:
    """``(total, 本页摘要)``：active → draft → closed，再 ``updated_at DESC``、``id``。四条查询。"""
    if not taught:
        return 0, []
    filters: list[Any] = [Assignment.tenant_id == tenant_id, _visible(taught)]
    if status is not None:
        filters.append(Assignment.status == status)
    total = int(
        (await session.execute(select(func.count()).select_from(Assignment).where(*filters))).scalar_one()
    )
    rows = (
        (
            await session.execute(
                select(Assignment)
                .where(*filters)
                .order_by(_STATUS_ORDER, Assignment.updated_at.desc(), Assignment.id)
                .offset((page - 1) * page_size)
                .limit(page_size)
            )
        )
        .scalars()
        .all()
    )
    return total, await summarize_assignments(session, tenant_id=tenant_id, taught=taught, assignments=rows)


async def load_items(session: AsyncSession, *, tenant_id: UUID, assignment_id: UUID) -> list[AssignmentItem]:
    """作业的全部题目（``position`` 升序）。"""
    return list(
        (
            await session.execute(
                select(AssignmentItem)
                .where(AssignmentItem.tenant_id == tenant_id, AssignmentItem.assignment_id == assignment_id)
                .order_by(AssignmentItem.position)
            )
        ).scalars()
    )


async def set_assignment_status(
    session: AsyncSession, *, assignment: Assignment, status: AssignmentStatus, now: datetime
) -> None:
    """关闭 / 重新开放（旧 ``setAssignmentStatus``：无条件覆盖，重复调用幂等）。调用方先锁行。"""
    assignment.status = status
    assignment.updated_at = now
    await session.flush()


async def set_retry_settings(
    session: AsyncSession,
    *,
    assignment: Assignment,
    enabled: bool,
    reveal: RetryReveal,
    question_mode: RetryQuestionMode,
    now: datetime,
) -> None:
    """改交后重练的三项设置（幂等）。调用方先锁行。已开始的重练只受之后的读取影响。"""
    assignment.retry_enabled = enabled
    assignment.retry_reveal = reveal
    assignment.retry_question_mode = question_mode
    assignment.updated_at = now
    await session.flush()


async def set_join_code_enabled(
    session: AsyncSession, *, assignment: Assignment, enabled: bool, now: datetime
) -> None:
    """开 / 关凭码领作业。已经领到的学生不受影响（他们的提交还在）。调用方先锁行。"""
    assignment.join_code_enabled = enabled
    assignment.updated_at = now
    await session.flush()


__all__ = [
    "ASSIGNMENT_CODE_MAX_ATTEMPTS",
    "AssignmentPreview",
    "AssignmentSummary",
    "create_assignment",
    "ensure_assignable_classes",
    "list_assignments",
    "load_items",
    "load_visible_assignment",
    "preview_items",
    "set_assignment_status",
    "set_join_code_enabled",
    "set_retry_settings",
    "summarize_assignments",
]
