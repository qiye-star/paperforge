"""交卷与提交重算（docs/plan/13 R1/R2/R3/R11，§4.4）。

``submit_submission`` 是**一个事务**里的全部工作（调用方的请求事务，调用方提交后再发批改信号）：

1. ``SELECT … FOR UPDATE`` 锁住当前学生自己的提交行，再判可写（关闭 → 过期 → 已交卷）。同一份提交并发交两次：
   第二个请求在行锁上等第一个提交完，醒来看到的已经是交卷后的状态 → 409 ``resource_not_writable``——
   评分行主键与批改运行的幂等键永远不会被撞。
2. 逐题 ``scoring.grade_objective``（R11/R12 的判定顺序全在里面）：
   - ``scored`` → 写 ``submission_scores``：``graded_by = auto``、``confirmed_at = now``
     （R2：客观题不必教师复核，但可以改）。空白题在这里得 0 分（空白不送模型，省配额）。
   - ``needs_review`` 且有作答内容 → 送自动给分；**不建评分行**（``score`` 语义上就是 NULL：
     列 ``graded_by`` 非空，没有「谁给的」可写；批改 worker 出结果时再建）。
   - ``needs_review`` 且没有作答内容（无标准答案的空白题）→ 同样不建行，等教师手工打分。
   - 这道题已经有评分行（教师给还没交的提交录过分，R3 纸质作业场景）→ 教师的分优先，跳过。
3. 状态 ``status_after_submit``：有要自动给分的题 → ``ai_grading`` 并建一条 ``grading_runs``
   （``queued``、``attempt = 0``、幂等键 ``{submission_id}:grade-v1``，R7）；没有 → ``ai_graded``
   （「待复核」）。``submitted`` 只在这个事务里「经过」，不落库。
4. 紧接着做一次 ``recompute_submission``（R3 重算 + 总分 = 已有分数之和，``score IS NULL`` 的题不计）：没有要
   自动给分的题、且每题都已确认（全客观题卷，客观题 auto 判分即确认）→ 当场 ``reviewed``（终审 B-I1 裁定）。
   否则全客观题的班级小测要教师对每份提交做一次无意义的写操作才能进 ``reviewed``，批量发布全部跳过。
   有题等教师手工打分（无标准答案的主观题）的仍停在 ``ai_graded``；``ai_grading`` 状态冻结，重算不动它。

``recompute_submission`` 供批改台（T7）与批改收尾（T6c）调用：重算总分，再按 R3 重算
``ai_graded ⇄ reviewed``；还没交的提交（``assigned``/``in_progress``）被教师逐题打满时也进
``reviewed``（R3）。
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal
from typing import Final
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models.teaching import (
    AssignmentItem,
    GradingRun,
    Submission,
    SubmissionAnswer,
    SubmissionScore,
)
from jianti_adapters.teaching import answers_repository as answers
from jianti_adapters.teaching.assignments_repository import load_items
from jianti_adapters.teaching.students import require_current_student
from jianti_core.errors import NotFoundError
from jianti_core.types import TenantContext
from jianti_domains.enums import AnswerStatus, ExtractionRunStatus, GradedBy, QuestionType, SubmissionStatus
from jianti_domains.teaching.grading import grading_idempotency_key
from jianti_domains.teaching.scoring import grade_objective
from jianti_domains.teaching.submission_state import (
    STUDENT_WRITABLE,
    recompute_review_status,
    status_after_submit,
)

_ZERO: Final = Decimal("0")


@dataclass(frozen=True, slots=True)
class SubmitResult:
    status: SubmissionStatus
    #: 交卷时自动定了分的题数（客观题判分 + 空白题 0 分）。
    auto_scored_count: int
    #: 还没有分的题数（送自动给分的 + 等教师手工打分的）。
    pending_count: int
    #: 新建的批改运行；``None`` = 没有题要自动给分。调用方提交事务之后再据此发信号。
    run_id: UUID | None


async def submit_submission(
    session: AsyncSession, *, ctx: TenantContext, submission_id: UUID, now: datetime
) -> SubmitResult:
    """当前学生交卷：判客观题 + 建批改运行，全部在调用方的事务里（见模块 docstring）。

    别人的 / 不存在的提交 404；未关联学生档案 404 ``student_not_linked``；关闭 / 过期 / 已交卷 409。
    """
    student = await require_current_student(session, ctx)
    record = await answers.load_my_submission(
        session, tenant_id=ctx.tenant_id, student_id=student.id, submission_id=submission_id, for_update=True
    )
    record.ensure_writable(now)
    submission, assignment = record.submission, record.assignment

    items = await load_items(session, tenant_id=ctx.tenant_id, assignment_id=assignment.id)
    submitted_answers = await answers.load_answers(session, submission_id=submission.id)
    existing_scores = await _load_scores(session, submission_id=submission.id)

    auto_scored = 0
    needs_ai = False
    for item in items:
        if item.question_id in existing_scores:
            continue
        answer = submitted_answers.get(item.question_id)
        grade = grade_objective(
            question_type=QuestionType(item.snapshot["type"]),
            answer_status=AnswerStatus(item.snapshot["answerStatus"]),
            standard_answer=item.snapshot.get("answer"),
            choice_keys=answer.choice_keys if answer is not None else None,
            text=answer.answer_text if answer is not None else None,
            has_images=bool(answers.image_keys_of(answer)),
            max_score=Decimal(item.max_score),
            partial_credit_multiple=assignment.partial_credit_multiple,
        )
        if grade.outcome == "scored":
            session.add(
                SubmissionScore(
                    tenant_id=ctx.tenant_id,
                    submission_id=submission.id,
                    question_id=item.question_id,
                    score=grade.score,
                    graded_by=GradedBy.AUTO,
                    confirmed_at=now,
                    updated_at=now,
                )
            )
            auto_scored += 1
        elif _has_content(answer):
            needs_ai = True

    run_id: UUID | None = None
    if needs_ai:
        run = GradingRun(
            tenant_id=ctx.tenant_id,
            submission_id=submission.id,
            status=ExtractionRunStatus.QUEUED,
            attempt=0,
            idempotency_key=grading_idempotency_key(submission.id),
            queued_at=now,
            created_at=now,
            updated_at=now,
        )
        session.add(run)
        await session.flush()
        run_id = run.id

    submission.status = status_after_submit(needs_ai=needs_ai)
    if submission.started_at is None:
        submission.started_at = now
    submission.submitted_at = now
    submission.updated_at = now
    await session.flush()
    await recompute_submission(session, submission_id=submission.id, now=now)
    scores = await _load_scores(session, submission_id=submission.id)

    pending = sum(1 for item in items if _pending(scores.get(item.question_id)))
    return SubmitResult(
        status=submission.status, auto_scored_count=auto_scored, pending_count=pending, run_id=run_id
    )


async def recompute_submission(session: AsyncSession, *, submission_id: UUID, now: datetime) -> None:
    """总分 = Σ 非空 ``score``；R3 状态重算（见模块 docstring）。调用方负责鉴权与锁行。"""
    submission = (
        await session.execute(select(Submission).where(Submission.id == submission_id))
    ).scalar_one_or_none()
    if submission is None:
        raise NotFoundError()
    items = await load_items(session, tenant_id=submission.tenant_id, assignment_id=submission.assignment_id)
    scores = await _load_scores(session, submission_id=submission.id)
    all_confirmed = _all_confirmed(items, scores)

    submission.total_score = _total(scores.values())
    if submission.status in STUDENT_WRITABLE:
        status = SubmissionStatus.REVIEWED if all_confirmed and items else submission.status
    else:
        status = recompute_review_status(submission.status, all_confirmed=all_confirmed)
    if status is not submission.status:
        submission.status = status
        if status is SubmissionStatus.REVIEWED:
            submission.graded_at = now
    submission.updated_at = now
    await session.flush()


async def _load_scores(session: AsyncSession, *, submission_id: UUID) -> dict[UUID, SubmissionScore]:
    rows = await session.execute(
        select(SubmissionScore).where(SubmissionScore.submission_id == submission_id)
    )
    return {score.question_id: score for score in rows.scalars()}


def _has_content(answer: SubmissionAnswer | None) -> bool:
    if answer is None:
        return False
    return bool(answer.choice_keys) or bool(answer.answer_text) or bool(answers.image_keys_of(answer))


def _pending(score: SubmissionScore | None) -> bool:
    return score is None or score.score is None


def _all_confirmed(items: list[AssignmentItem], scores: dict[UUID, SubmissionScore]) -> bool:
    """R3：每一题都 ``score IS NOT NULL AND confirmed_at IS NOT NULL``（没有评分行的题当然不算）。"""
    for item in items:
        score = scores.get(item.question_id)
        if score is None or score.score is None or score.confirmed_at is None:
            return False
    return True


def _total(scores: Iterable[SubmissionScore]) -> Decimal:
    total = _ZERO
    for score in scores:
        if score.score is not None:
            total += Decimal(score.score)
    return total


__all__ = ["SubmitResult", "recompute_submission", "submit_submission"]
