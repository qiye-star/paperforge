"""教师批改台的数据库读写（docs/plan/13 Task 7，R2/R3/R8/R13/R20/R21）。

**可见范围**（R21）：每一条读 / 写提交的查询都带 ``submissions.tenant_id`` 与
``submissions.class_id ∈ 任教班级``（``students.taught_class_ids``），取到之后再过一遍
``access.can_grade_submission``（角色兜底）。别人班的、跨租户的、不存在的提交同一个 ``NotFoundError``。

**评分行语义**（R2）：

- 提交时待自动给分的题**不建**评分行（T5）——这里所有读评分的地方都把「缺行」当 ``score = NULL``、未确认；
  教师给这种题打分是 upsert。
- 改分 = 写 ``score``、``graded_by = teacher``、``confirmed_at = now``；采纳 = ``score = ai_score``、置
  ``confirmed_at``、``graded_by = ai``；驳回 = 未确认的 ``ai`` 行 ``score = NULL``。
  ``ai_*`` 列**永不被教师操作覆盖**。
- 自动给分永不直接发布（R8）：发布只收 ``reviewed``（R3），``reviewed`` 要求每题都已确认，而 ``ai`` 行只有
  教师采纳 / 改分才会被确认。

**加锁**：写路径先 ``SELECT … FOR UPDATE OF submissions`` 锁提交行（一批提交按 ``id`` 升序锁，两个批量操作不会
互相死锁），再判作业状态（``ensure_teacher_can_score``，关闭 409），改完调 ``recompute_submission`` 重算总分与
``ai_graded ⇄ reviewed``。作业行不锁：关闭与改分的竞态窗口只有一个请求那么长，关闭本身不改分，漏过去的那一笔
与「关闭前一刻改的分」没有区别。重新自动给分要同时动运行与提交——照 T6a 回收器的顺序**先锁运行、再锁提交**
（「运行 → 提交 → tenant_settings」），反过来会和回收器互相等待。SQLite（api 测试）忽略 ``FOR UPDATE``。
"""

from __future__ import annotations

from collections.abc import Sequence
from collections.abc import Set as AbstractSet
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal
from typing import Final
from uuid import UUID

from sqlalchemy import case, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models.teaching import (
    Assignment,
    AssignmentItem,
    GradingRun,
    Student,
    Submission,
    SubmissionScore,
    TeachingClass,
)
from jianti_adapters.teaching.assignments_repository import load_items
from jianti_adapters.teaching.mistakes_repository import apply_mistake_outcomes
from jianti_adapters.teaching.submission_service import recompute_submission
from jianti_core.errors import NotFoundError, ResourceNotWritableError, ValidationError
from jianti_core.types import TenantContext
from jianti_domains.enums import ExtractionRunStatus, GradedBy, MistakeSource, SubmissionStatus
from jianti_domains.teaching.access import can_grade_submission
from jianti_domains.teaching.grading import LOW_CONFIDENCE_THRESHOLD
from jianti_domains.teaching.submission_state import (
    REVIEW_RECOMPUTABLE,
    STUDENT_WRITABLE,
    ensure_teacher_can_score,
)

#: 教师调分步长（docs/plan/13 全局约束）。
SCORE_STEP: Final = Decimal("0.5")

#: 发布时跳过的原因（§4.1 ``publishAssignment``）。
NOT_REVIEWED: Final = "not_reviewed"


# ── 取提交 ──────────────────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class ReviewTarget:
    submission: Submission
    assignment: Assignment
    student: Student
    class_name: str


async def load_review_target(
    session: AsyncSession,
    ctx: TenantContext,
    *,
    taught: AbstractSet[UUID],
    submission_id: UUID,
    for_update: bool = False,
) -> ReviewTarget:
    """任教班级里的一份提交（连带作业、学生、班名）；否则 ``NotFoundError``。``for_update`` 只锁提交行。"""
    if not taught:
        raise NotFoundError()
    statement = (
        select(Submission, Assignment, Student, TeachingClass.name)
        .join(Assignment, Assignment.id == Submission.assignment_id)
        .join(Student, Student.id == Submission.student_id)
        .join(TeachingClass, TeachingClass.id == Submission.class_id)
        .where(
            Submission.id == submission_id,
            Submission.tenant_id == ctx.tenant_id,
            Submission.class_id.in_(list(taught)),
        )
        .execution_options(populate_existing=True)
    )
    if for_update:
        statement = statement.with_for_update(of=Submission)
    row = (await session.execute(statement)).first()
    if row is None:
        raise NotFoundError()
    submission, assignment, student, class_name = row
    if not can_grade_submission(ctx, taught_class_ids=taught, class_id=submission.class_id):
        raise NotFoundError()
    return ReviewTarget(submission=submission, assignment=assignment, student=student, class_name=class_name)


async def load_scores(session: AsyncSession, *, submission_id: UUID) -> dict[UUID, SubmissionScore]:
    rows = await session.execute(
        select(SubmissionScore).where(SubmissionScore.submission_id == submission_id)
    )
    return {score.question_id: score for score in rows.scalars()}


async def load_grading_run(
    session: AsyncSession, *, submission_id: UUID, for_update: bool = False
) -> GradingRun | None:
    """一份提交至多一条批改运行（幂等键 ``{submission_id}:grade-v1``，R7）。"""
    statement = (
        select(GradingRun)
        .where(GradingRun.submission_id == submission_id)
        .execution_options(populate_existing=True)
    )
    if for_update:
        statement = statement.with_for_update()
    return (await session.execute(statement)).scalar_one_or_none()


async def load_assignment_item(
    session: AsyncSession, *, tenant_id: UUID, assignment_id: UUID, question_id: UUID
) -> AssignmentItem:
    """作业里的一道题；不在这份作业里 → ``NotFoundError``。"""
    item = (
        await session.execute(
            select(AssignmentItem).where(
                AssignmentItem.tenant_id == tenant_id,
                AssignmentItem.assignment_id == assignment_id,
                AssignmentItem.question_id == question_id,
            )
        )
    ).scalar_one_or_none()
    if item is None:
        raise NotFoundError()
    return item


# ── 单份提交的写 ────────────────────────────────────────────────────────────


def validate_teacher_score(score: Decimal, *, max_score: Decimal) -> Decimal:
    """``0 ≤ score ≤ max_score`` 且是 0.5 的整数倍，否则 ``ValidationError``（422）。返回规整到两位的值。"""
    if not score.is_finite() or score < 0 or score > max_score:
        raise ValidationError("分数超出范围", reason="score_out_of_range", maxScore=float(max_score))
    if score % SCORE_STEP != 0:
        raise ValidationError("分数须为 0.5 的整数倍", reason="score_step")
    return score.quantize(Decimal("0.01"))


async def set_teacher_score(
    session: AsyncSession,
    target: ReviewTarget,
    *,
    item: AssignmentItem,
    score: Decimal,
    comment: str | None,
    now: datetime,
) -> SubmissionScore:
    """改分（缺行就建行）：``graded_by = teacher``、已确认；``comment = None`` 表示不改评语。

    ``ai_*`` 不动。**分数没变、原分是自动判分 / 自动给分时保留 ``graded_by``**（只确认 + 写评语）：
    13 追加需求把给分改成「选择分数 + 评语」，老师给自动给分补一句评语时分数原样提交——记成
    ``teacher`` 会让「自动给分准确率」把它当成被推翻（等同于「采纳 + 写评语」）。
    """
    ensure_teacher_can_score(assignment_status=target.assignment.status)
    value = validate_teacher_score(score, max_score=Decimal(item.max_score))
    row = (await load_scores(session, submission_id=target.submission.id)).get(item.question_id)
    if row is None:
        row = SubmissionScore(
            tenant_id=target.submission.tenant_id,
            submission_id=target.submission.id,
            question_id=item.question_id,
            comment="",
        )
        session.add(row)
    unchanged_machine_score = (
        row.score is not None
        and Decimal(row.score) == value
        and row.graded_by in (GradedBy.AUTO, GradedBy.AI)
    )
    row.score = value
    if not unchanged_machine_score:
        row.graded_by = GradedBy.TEACHER
    row.confirmed_at = now
    if comment is not None:
        row.comment = comment
    row.updated_at = now
    await session.flush()
    await recompute_submission(session, submission_id=target.submission.id, now=now)
    return row


def _adopt(row: SubmissionScore, now: datetime) -> None:
    row.score = row.ai_score
    row.graded_by = GradedBy.AI
    row.confirmed_at = now
    row.updated_at = now


async def adopt_ai_score(
    session: AsyncSession, target: ReviewTarget, *, item: AssignmentItem, now: datetime
) -> SubmissionScore:
    """单题采纳：把分数请回 ``ai_score`` 并确认（驳回过、教师改过的也行——这是教师显式点的）。

    这道题没有自动给分的分数（客观题、无标准答案的题、还没批）→ 422 ``validation_failed``。
    """
    ensure_teacher_can_score(assignment_status=target.assignment.status)
    row = (await load_scores(session, submission_id=target.submission.id)).get(item.question_id)
    if row is None or row.ai_score is None:
        raise ValidationError("这道题没有自动给分", reason="no_ai_score")
    _adopt(row, now)
    await session.flush()
    await recompute_submission(session, submission_id=target.submission.id, now=now)
    return row


async def _unconfirmed_ai_rows(
    session: AsyncSession, *, submission_ids: Sequence[UUID], question_id: UUID | None
) -> list[SubmissionScore]:
    """未确认的 ``graded_by = ai`` 行（教师改过的 ``teacher`` 行、客观题 ``auto`` 行都不在内）。"""
    if not submission_ids:
        return []
    statement = select(SubmissionScore).where(
        SubmissionScore.submission_id.in_(list(submission_ids)),
        SubmissionScore.graded_by == GradedBy.AI,
        SubmissionScore.confirmed_at.is_(None),
    )
    if question_id is not None:
        statement = statement.where(SubmissionScore.question_id == question_id)
    return list((await session.execute(statement)).scalars())


async def adopt_all(session: AsyncSession, target: ReviewTarget, *, now: datetime) -> int:
    """整卷采纳：每道未确认、有 ``ai_score`` 的 ``ai`` 行都采纳。返回采纳了几题。"""
    ensure_teacher_can_score(assignment_status=target.assignment.status)
    rows = [
        row
        for row in await _unconfirmed_ai_rows(
            session, submission_ids=[target.submission.id], question_id=None
        )
        if row.ai_score is not None
    ]
    for row in rows:
        _adopt(row, now)
    await session.flush()
    await recompute_submission(session, submission_id=target.submission.id, now=now)
    return len(rows)


async def reject_ai(session: AsyncSession, target: ReviewTarget, *, now: datetime) -> int:
    """驳回全部自动给分（R2）：未确认的 ``ai`` 行 ``score = NULL``，``ai_*`` 保留。返回驳回了几题。"""
    ensure_teacher_can_score(assignment_status=target.assignment.status)
    rows = [
        row
        for row in await _unconfirmed_ai_rows(
            session, submission_ids=[target.submission.id], question_id=None
        )
        if row.score is not None
    ]
    for row in rows:
        row.score = None
        row.updated_at = now
    await session.flush()
    await recompute_submission(session, submission_id=target.submission.id, now=now)
    return len(rows)


async def update_comment(session: AsyncSession, target: ReviewTarget, *, comment: str, now: datetime) -> None:
    ensure_teacher_can_score(assignment_status=target.assignment.status)
    target.submission.teacher_comment = comment
    target.submission.updated_at = now
    await session.flush()


async def retry_grading(
    session: AsyncSession,
    ctx: TenantContext,
    *,
    taught: AbstractSet[UUID],
    submission_id: UUID,
    now: datetime,
) -> UUID:
    """重新自动给分：运行 ``failed → queued``（``attempt = 0``、清错误、``next_attempt_at = now``），
    提交 ``ai_graded → ai_grading``。返回运行 id，调用方提交事务后再发信号。

    先不加锁地按任教班级取提交（鉴权），再**先锁运行、后锁提交**（见模块 docstring）。没有运行、运行不是
    ``failed``、提交已不是 ``ai_graded``（教师已经全部复核 / 发布）→ 409 ``resource_not_writable``。
    同一行、同一个幂等键（R7）。
    """
    await load_review_target(session, ctx, taught=taught, submission_id=submission_id)
    run = await load_grading_run(session, submission_id=submission_id, for_update=True)
    target = await load_review_target(
        session, ctx, taught=taught, submission_id=submission_id, for_update=True
    )
    if (
        run is None
        or run.status is not ExtractionRunStatus.FAILED
        or target.submission.status is not SubmissionStatus.AI_GRADED
    ):
        raise ResourceNotWritableError("只有自动给分失败的提交可以重新自动给分")
    run.status = ExtractionRunStatus.QUEUED
    run.attempt = 0
    run.error = None
    run.error_code = None
    run.next_attempt_at = now
    run.lease_owner = None
    run.lease_expires_at = None
    run.finished_at = None
    run.queued_at = now
    run.updated_at = now
    target.submission.status = SubmissionStatus.AI_GRADING
    target.submission.updated_at = now
    await session.flush()
    return run.id


# ── 一份作业下的多份提交 ────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class SubmissionRow:
    submission: Submission
    student: Student
    class_name: str
    #: 还需要教师处理的题数（``score IS NULL OR confirmed_at IS NULL``，缺行也算）。
    pending_count: int
    #: 置信度低（``< 0.7``）且还没确认的自动给分题数——确认过的低置信度分数不再需要红圈。
    low_confidence_count: int
    grading_failed: bool


async def list_submission_rows(
    session: AsyncSession, *, tenant_id: UUID, assignment_id: UUID, class_ids: AbstractSet[UUID]
) -> list[SubmissionRow]:
    """作业在 ``class_ids`` 里的全部提交，按班名、学号、姓名排序。四条查询，与提交数无关。"""
    if not class_ids:
        return []
    rows = (
        await session.execute(
            select(Submission, Student, TeachingClass.name)
            .join(Student, Student.id == Submission.student_id)
            .join(TeachingClass, TeachingClass.id == Submission.class_id)
            .where(
                Submission.tenant_id == tenant_id,
                Submission.assignment_id == assignment_id,
                Submission.class_id.in_(list(class_ids)),
            )
            .order_by(TeachingClass.name, Student.student_no, Student.name, Submission.id)
        )
    ).all()
    if not rows:
        return []
    ids = [submission.id for submission, _, _ in rows]
    item_count = int(
        (
            await session.execute(
                select(func.count())
                .select_from(AssignmentItem)
                .where(AssignmentItem.tenant_id == tenant_id, AssignmentItem.assignment_id == assignment_id)
            )
        ).scalar_one()
    )
    confirmed = func.sum(
        case((SubmissionScore.score.is_not(None) & SubmissionScore.confirmed_at.is_not(None), 1), else_=0)
    )
    low = func.sum(
        case(
            (
                (SubmissionScore.ai_confidence < LOW_CONFIDENCE_THRESHOLD)
                & SubmissionScore.confirmed_at.is_(None),
                1,
            ),
            else_=0,
        )
    )
    tallies = {
        submission_id: (int(done or 0), int(flagged or 0))
        for submission_id, done, flagged in (
            await session.execute(
                select(SubmissionScore.submission_id, confirmed, low)
                .where(SubmissionScore.submission_id.in_(ids))
                .group_by(SubmissionScore.submission_id)
            )
        ).all()
    }
    failed = set(
        (
            await session.execute(
                select(GradingRun.submission_id).where(
                    GradingRun.submission_id.in_(ids), GradingRun.status == ExtractionRunStatus.FAILED
                )
            )
        ).scalars()
    )
    result: list[SubmissionRow] = []
    for submission, student, class_name in rows:
        done, flagged = tallies.get(submission.id, (0, 0))
        result.append(
            SubmissionRow(
                submission=submission,
                student=student,
                class_name=class_name,
                pending_count=max(item_count - done, 0),
                low_confidence_count=flagged,
                grading_failed=submission.id in failed,
            )
        )
    return result


async def lock_submissions(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    assignment_id: UUID,
    class_ids: AbstractSet[UUID],
    submission_ids: Sequence[UUID] | None = None,
) -> list[Submission]:
    """锁住作业在 ``class_ids`` 里的提交（按 ``id`` 升序，批量操作之间不会死锁）。

    给了 ``submission_ids`` 就只锁这些——其中任何一个不在范围里（别的作业、没任教的班、不存在）整批
    ``NotFoundError``（R21「整批 404」）。
    """
    if not class_ids:
        raise NotFoundError()
    statement = (
        select(Submission)
        .where(
            Submission.tenant_id == tenant_id,
            Submission.assignment_id == assignment_id,
            Submission.class_id.in_(list(class_ids)),
        )
        .order_by(Submission.id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if submission_ids is not None:
        wanted = set(submission_ids)
        statement = statement.where(Submission.id.in_(list(wanted)))
        locked = list((await session.execute(statement)).scalars())
        if {submission.id for submission in locked} != wanted:
            raise NotFoundError()
        return locked
    return list((await session.execute(statement)).scalars())


async def adopt_question(
    session: AsyncSession,
    *,
    assignment: Assignment,
    submissions: Sequence[Submission],
    question_id: UUID,
    now: datetime,
) -> int:
    """整题一键采纳：这些（已锁的）提交里这道题未确认、有 ``ai_score`` 的 ``ai`` 行。返回采纳了几份。"""
    ensure_teacher_can_score(assignment_status=assignment.status)
    rows = [
        row
        for row in await _unconfirmed_ai_rows(
            session, submission_ids=[submission.id for submission in submissions], question_id=question_id
        )
        if row.ai_score is not None
    ]
    for row in rows:
        _adopt(row, now)
    await session.flush()
    for submission_id in sorted({row.submission_id for row in rows}):
        await recompute_submission(session, submission_id=submission_id, now=now)
    return len(rows)


@dataclass(frozen=True, slots=True)
class PublishResult:
    published: int
    #: ``(submission_id, reason)``。
    skipped: tuple[tuple[UUID, str], ...]


async def publish(
    session: AsyncSession,
    *,
    assignment: Assignment,
    submissions: Sequence[Submission],
    now: datetime,
) -> PublishResult:
    """把（已锁的）提交里 ``reviewed`` 的发布（R3/R8），其余记进 ``skipped``；不因个别未复核整批失败。

    关闭的作业照样能发布（R13：发布不改分）。每份发布的提交把每题 ``(question_id, score, max_score)`` 落进
    错题本（R15，``source = assignment``、``source_id = 作业 id``）——学生此刻才看得到分。``reviewed`` 保证每题
    都有分；万一有 ``score IS NULL`` 的题（不该出现）跳过它，不当 0 分入本。

    判 ``reviewed`` 之前先对每份（``ai_graded``/``reviewed``/未交的）提交做一次 R3 重算（终审 B-I1）：
    每题都已确认
    却停在 ``ai_graded`` 的提交（修复前交的全客观题卷）照样能批量发布，不必逐份「空写」一次；反过来，状态是
    ``reviewed`` 却有题未确认的（不该出现）会退回 ``ai_graded`` 被跳过。R8 不受影响——``reviewed`` 仍要求每题
    ``score`` 与 ``confirmed_at`` 都非空。``ai_grading`` 的提交状态冻结，不重算。
    """
    items = await load_items(session, tenant_id=assignment.tenant_id, assignment_id=assignment.id)
    max_scores = {item.question_id: Decimal(item.max_score) for item in items}
    published = 0
    skipped: list[tuple[UUID, str]] = []
    for submission in submissions:
        if submission.status in REVIEW_RECOMPUTABLE or submission.status in STUDENT_WRITABLE:
            await recompute_submission(session, submission_id=submission.id, now=now)
        if submission.status is not SubmissionStatus.REVIEWED:
            skipped.append((submission.id, NOT_REVIEWED))
            continue
        submission.status = SubmissionStatus.PUBLISHED
        submission.published_at = now
        submission.updated_at = now
        scores = await load_scores(session, submission_id=submission.id)
        outcomes = [
            (question_id, Decimal(row.score), max_score)
            for question_id, max_score in max_scores.items()
            if (row := scores.get(question_id)) is not None and row.score is not None
        ]
        await apply_mistake_outcomes(
            session,
            tenant_id=assignment.tenant_id,
            student_id=submission.student_id,
            outcomes=outcomes,
            source=MistakeSource.ASSIGNMENT,
            source_id=assignment.id,
            now=now,
        )
        published += 1
    await session.flush()
    return PublishResult(published=published, skipped=tuple(skipped))


__all__ = [
    "NOT_REVIEWED",
    "SCORE_STEP",
    "PublishResult",
    "ReviewTarget",
    "SubmissionRow",
    "adopt_ai_score",
    "adopt_all",
    "adopt_question",
    "list_submission_rows",
    "load_assignment_item",
    "load_grading_run",
    "load_review_target",
    "load_scores",
    "lock_submissions",
    "publish",
    "reject_ai",
    "retry_grading",
    "set_teacher_score",
    "update_comment",
    "validate_teacher_score",
]
