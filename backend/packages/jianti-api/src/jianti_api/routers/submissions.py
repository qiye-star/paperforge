"""``/submissions``：教师批改台·按学生视图（docs/plan/13 Task 7，§4.1「批改」七个端点）。

权限一律 ``SUBMISSION_GRADE``（只有教师 ◐，学校管理员 ○ → 404）；「仅任教班级」由 ``taught_class_ids`` +
``access.can_grade_submission`` 补上（``jianti_adapters.teaching.review_repository.load_review_target``），
别人班的提交与不存在的提交同一个 404（R21）。

写端点（改分、采纳、整卷采纳、驳回、评语）一个请求事务：先 ``FOR UPDATE`` 锁提交行、判作业没关闭
（``ensure_teacher_can_score``，关闭 409 ``assignment_closed``，R13），再改分、``recompute_submission``
重算总分与 ``ai_graded ⇄ reviewed``（R3）。``ai_*`` 列永不被教师操作覆盖（R2）。

重新自动给分（``retrySubmissionGrading``）照交卷的顺序：改运行与提交在请求事务里写完、**先提交再发信号**；
信号发不出去只记日志，``grading_dispatch_tick`` 兜底派发。加锁顺序「运行 → 提交」见仓储模块说明。

路由声明顺序：``/submissions/{id}`` 之下的子路径段数各不相同，互不冲突。
"""

from __future__ import annotations

import logging
from decimal import Decimal
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.teaching import answers_repository as answers
from jianti_adapters.teaching import review_repository as review
from jianti_adapters.teaching.assignments_repository import load_items
from jianti_adapters.teaching.snapshots import snapshot_signer
from jianti_adapters.teaching.students import taught_class_ids
from jianti_api.deps import get_session, require, storage, task_queue
from jianti_api.teaching_schemas import (
    AdoptedOut,
    RejectedOut,
    RetryGradingOut,
    ScoreOut,
    SetScoreIn,
    SubmissionReviewOut,
    UpdateSubmissionCommentIn,
    score_out,
    submission_review_out,
)
from jianti_core.time import now
from jianti_core.types import TenantContext
from jianti_domains.identity.policy import Action
from jianti_domains.ports import StoragePort, TaskQueuePort

logger = logging.getLogger("jianti.grading")

router = APIRouter(prefix="/submissions", tags=["submissions"])

GraderCtx = Annotated[TenantContext, Depends(require(Action.SUBMISSION_GRADE))]
Session = Annotated[AsyncSession, Depends(get_session)]
Store = Annotated[StoragePort, Depends(storage)]


async def _target(
    session: AsyncSession, ctx: TenantContext, submission_id: UUID, *, for_update: bool = False
) -> review.ReviewTarget:
    taught = await taught_class_ids(session, ctx)
    return await review.load_review_target(
        session, ctx, taught=taught, submission_id=submission_id, for_update=for_update
    )


async def _view(
    session: AsyncSession, store: StoragePort, target: review.ReviewTarget
) -> SubmissionReviewOut:
    submission = target.submission
    items = await load_items(session, tenant_id=submission.tenant_id, assignment_id=submission.assignment_id)
    submitted = await answers.load_answers(session, submission_id=submission.id)
    scores = await review.load_scores(session, submission_id=submission.id)
    run = await review.load_grading_run(session, submission_id=submission.id)
    signer = await snapshot_signer(
        session, store, tenant_id=submission.tenant_id, snapshots=[item.snapshot for item in items]
    )
    return await submission_review_out(store, target, items, submitted, scores, run, signer=signer)


@router.get(
    "/{submission_id}",
    response_model=SubmissionReviewOut,
    operation_id="getSubmissionForReview",
    summary="批改一份提交：题目（含答案）、学生作答、照片、每题得分与自动给分",
)
async def get_submission_for_review(
    submission_id: UUID, ctx: GraderCtx, session: Session, store: Store
) -> SubmissionReviewOut:
    """快照不剥离（含标准答案、解析、答案图）；题图与作答照片签成 300 秒的 URL。没有评分行的题
    （待自动给分、还没交）``score`` 为 ``null``、``needsReview = true``。非任教班级 404。
    """
    return await _view(session, store, await _target(session, ctx, submission_id))


@router.put(
    "/{submission_id}/scores/{question_id}",
    response_model=ScoreOut,
    operation_id="setSubmissionScore",
    summary="改分（保留自动给分的原始分）",
)
async def set_submission_score(
    submission_id: UUID, question_id: UUID, payload: SetScoreIn, ctx: GraderCtx, session: Session
) -> ScoreOut:
    """``0 ≤ score ≤ maxScore`` 且是 0.5 的整数倍，否则 422 ``validation_failed``；
    评语 ≤ 1000 字、不给就不改。
    写 ``gradedBy = teacher`` 并确认；``aiScore``/``aiComment`` 等原样保留。还没有评分行的题（待自动给分、
    纸质作业还没交）直接建行——每题都打过分即进入 ``reviewed``（R3）。作业已结束 409 ``assignment_closed``。
    """
    target = await _target(session, ctx, submission_id, for_update=True)
    item = await review.load_assignment_item(
        session,
        tenant_id=ctx.tenant_id,
        assignment_id=target.submission.assignment_id,
        question_id=question_id,
    )
    row = await review.set_teacher_score(
        session,
        target,
        item=item,
        score=Decimal(str(payload.score)),
        comment=payload.comment,
        now=now(),
    )
    return score_out(row)


@router.post(
    "/{submission_id}/scores/{question_id}/adopt",
    response_model=ScoreOut,
    operation_id="adoptAiScore",
    summary="采纳这道题的自动给分",
)
async def adopt_ai_score(
    submission_id: UUID, question_id: UUID, ctx: GraderCtx, session: Session
) -> ScoreOut:
    """分数取自动给分的原始分并确认，``gradedBy`` 仍是 ``ai``。这道题没有自动给分的分数 422
    ``validation_failed``；作业已结束 409 ``assignment_closed``。
    """
    target = await _target(session, ctx, submission_id, for_update=True)
    item = await review.load_assignment_item(
        session,
        tenant_id=ctx.tenant_id,
        assignment_id=target.submission.assignment_id,
        question_id=question_id,
    )
    return score_out(await review.adopt_ai_score(session, target, item=item, now=now()))


@router.post(
    "/{submission_id}/adopt-all",
    response_model=AdoptedOut,
    operation_id="adoptAllAiScores",
    summary="整卷采纳还没确认的自动给分",
)
async def adopt_all_ai_scores(submission_id: UUID, ctx: GraderCtx, session: Session) -> AdoptedOut:
    """只动未确认、有分数的自动给分；教师改过的分与客观题判分不动。作业已结束 409 ``assignment_closed``。"""
    target = await _target(session, ctx, submission_id, for_update=True)
    return AdoptedOut(adopted=await review.adopt_all(session, target, now=now()))


@router.post(
    "/{submission_id}/reject-ai",
    response_model=RejectedOut,
    operation_id="rejectAiScores",
    summary="驳回全部还没确认的自动给分",
)
async def reject_ai_scores(submission_id: UUID, ctx: GraderCtx, session: Session) -> RejectedOut:
    """未确认的自动给分分数清空（等教师手工打分），自动给分的原始分与评语保留。

    作业已结束 409 ``assignment_closed``。
    """
    target = await _target(session, ctx, submission_id, for_update=True)
    return RejectedOut(rejected=await review.reject_ai(session, target, now=now()))


@router.patch(
    "/{submission_id}",
    response_model=SubmissionReviewOut,
    operation_id="updateSubmissionComment",
    summary="写整卷评语",
)
async def update_submission_comment(
    submission_id: UUID, payload: UpdateSubmissionCommentIn, ctx: GraderCtx, session: Session, store: Store
) -> SubmissionReviewOut:
    """≤ 1000 字（超了 422）；学生在发布后看到。作业已结束 409 ``assignment_closed``。"""
    target = await _target(session, ctx, submission_id, for_update=True)
    await review.update_comment(session, target, comment=payload.teacher_comment, now=now())
    return await _view(session, store, target)


@router.post(
    "/{submission_id}/grading/retry",
    response_model=RetryGradingOut,
    status_code=202,
    operation_id="retrySubmissionGrading",
    summary="自动给分失败后重新自动给分",
)
async def retry_submission_grading(
    submission_id: UUID,
    ctx: GraderCtx,
    session: Session,
    queue: Annotated[TaskQueuePort, Depends(task_queue)],
) -> RetryGradingOut:
    """批改运行回到队列（重试次数清零、错误清空），提交回到「自动给分中」；已出结果的题不重批。
    运行不是失败状态（或提交已复核 / 发布）409 ``resource_not_writable``。
    """
    taught = await taught_class_ids(session, ctx)
    run_id = await review.retry_grading(session, ctx, taught=taught, submission_id=submission_id, now=now())
    # 先让运行回到 queued 的状态对 worker 可见，再发信号（见模块 docstring）。
    await session.commit()
    try:
        queued = await queue.enqueue_grading(tenant_id=ctx.tenant_id, run_id=run_id)
    except Exception:  # 信号只是加速，派发由 grading_dispatch_tick 兜底
        logger.warning("批改信号发送失败，等待周期派发：run %s", run_id, exc_info=True)
        queued = False
    return RetryGradingOut(queued=queued)
