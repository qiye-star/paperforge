"""``/student``：学生作答与交卷（docs/plan/13 Task 5，§4.1「学生」前八个端点）。

权限一律 ``SUBMISSION_ANSWER``（只有学生 ◐）——教师、学校管理员调学生端 404。「◐ 仅自己的提交」由
``resolve_current_student`` / ``require_current_student``（``students.user_id = ctx.user_id``，R17）
加上每条查询都带的 ``student_id`` 约束补上（``jianti_adapters.teaching.answers_repository``）：
别人的提交与不存在的提交同一个 404。
没关联学生档案的账号：列表返回空，单个资源 404 ``student_not_linked``。

写路径（保存草稿、附 / 删照片、交卷）都先锁提交行（``FOR UPDATE``）再判可写，顺序固定：关闭 → 过期 → 状态
（R13，``ensure_student_can_write``）；再判答题方式（R22，``ensure_answer_allowed``）。

交卷（``submitMySubmission``）照 ``queue_document_extraction`` 的顺序：判分 + 建批改运行在请求事务里一次写完，
**先提交再发信号**——worker 在另一条连接上，看不到未提交的运行行；信号发不出去（Redis 抖动）只记日志，交卷结果
不受影响，``grading_dispatch_tick`` 会把 ``queued`` 的运行派发出去。

成绩（``getMyResult``）非 ``published`` 一律 404（规格风险表「成绩提前泄露」）。

路由声明顺序：字面量路径 ``GET /student/assignments`` 在前；``/student/submissions/{id}`` 之下的
子路径段数各不相同，互不冲突。
"""

from __future__ import annotations

import logging
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models.teaching import SubmissionScore
from jianti_adapters.storage.validation import confirm_uploaded_image
from jianti_adapters.teaching import answers_repository as answers
from jianti_adapters.teaching import join_code
from jianti_adapters.teaching.snapshots import snapshot_signer
from jianti_adapters.teaching.students import require_current_student, resolve_current_student
from jianti_adapters.teaching.submission_service import submit_submission
from jianti_api.deps import get_session, require, storage, task_queue
from jianti_api.files_acl import authorize_key
from jianti_api.student_schemas import (
    AnswerOut,
    ConfirmAnswerImageIn,
    JoinByCodeIn,
    JoinByCodeOut,
    MyAssignmentOut,
    MyResultOut,
    MySubmissionOut,
    SaveAnswersIn,
    SaveAnswersOut,
    SubmitResultOut,
    answer_out,
    my_assignment_out,
    my_result_out,
    my_submission_out,
    view_status,
)
from jianti_core.errors import AnswerImageLimitError, InvalidStorageKeyError, NotFoundError
from jianti_core.time import now
from jianti_core.types import TenantContext
from jianti_domains.enums import SubmissionStatus
from jianti_domains.identity.policy import Action
from jianti_domains.ports import StoragePort, TaskQueuePort
from jianti_domains.storage_keys import Purpose, SubmissionKey, parse_key
from jianti_domains.teaching.scoring import MAX_IMAGES_PER_ANSWER
from jianti_domains.teaching.submission_state import ensure_answer_allowed

logger = logging.getLogger("jianti.student")

router = APIRouter(prefix="/student", tags=["student"])

StudentCtx = Annotated[TenantContext, Depends(require(Action.SUBMISSION_ANSWER))]
Session = Annotated[AsyncSession, Depends(get_session)]
Store = Annotated[StoragePort, Depends(storage)]


async def _mine(
    session: AsyncSession, ctx: TenantContext, submission_id: UUID, *, for_update: bool = False
) -> answers.MySubmission:
    student = await require_current_student(session, ctx)
    return await answers.load_my_submission(
        session,
        tenant_id=ctx.tenant_id,
        student_id=student.id,
        submission_id=submission_id,
        for_update=for_update,
    )


async def _view(session: AsyncSession, store: StoragePort, record: answers.MySubmission) -> MySubmissionOut:
    items = await answers.load_submission_items(session, record)
    submitted = await answers.load_answers(session, submission_id=record.submission.id)
    signer = await snapshot_signer(
        session, store, tenant_id=record.submission.tenant_id, snapshots=[item.snapshot for item in items]
    )
    return await my_submission_out(store, record, items, submitted, now=now(), signer=signer)


@router.get(
    "/assignments",
    response_model=list[MyAssignmentOut],
    operation_id="listMyAssignments",
    summary="我的作业（按截止时间升序，没有截止时间的排后）",
)
async def list_my_assignments(ctx: StudentCtx, session: Session) -> list[MyAssignmentOut]:
    """只含自己的提交；没关联学生档案返回空列表。分数只在 ``published`` 时给（R1）。
    ``questionCount`` / ``answeredCount`` 给进度环用：已答 = 选项非空、文字非空白或有照片（同交卷时的判定）。
    """
    student = await resolve_current_student(session, ctx)
    if student is None:
        return []
    rows = await answers.list_my_submissions(session, tenant_id=ctx.tenant_id, student_id=student.id)
    current = now()
    return [my_assignment_out(row, now=current) for row in rows]


@router.post(
    "/assignments/join",
    response_model=JoinByCodeOut,
    operation_id="joinAssignmentByCode",
    summary="凭作业码领一份作业（只拿这一份，不进班级；码无效 / 已关闭一律 404）",
)
async def join_assignment_by_code(body: JoinByCodeIn, ctx: StudentCtx, session: Session) -> JoinByCodeOut:
    """幂等：已经有这份作业就原样返回。没关联学生档案 404 ``student_not_linked``。"""
    student = await require_current_student(session, ctx)
    result = await join_code.join_by_code(
        session, tenant_id=ctx.tenant_id, student_id=student.id, code=body.code
    )
    return JoinByCodeOut(
        submission_id=result.submission_id,
        assignment_id=result.assignment_id,
        title=result.title,
        already_joined=result.already_joined,
    )


@router.post(
    "/submissions/{submission_id}/start",
    response_model=MySubmissionOut,
    operation_id="startMySubmission",
    summary="开始作答（未开始 → 作答中，幂等）",
)
async def start_my_submission(
    submission_id: UUID, ctx: StudentCtx, session: Session, store: Store
) -> MySubmissionOut:
    """``assigned → in_progress`` 并记下 ``startedAt``；已经开始 / 已交卷的原样返回作答视图。
    还没开始的作业已关闭或已过截止时间 → 409（``assignment_closed`` / ``assignment_past_due``）。
    """
    record = await _mine(session, ctx, submission_id, for_update=True)
    if record.submission.status is SubmissionStatus.ASSIGNED:
        current = now()
        record.ensure_writable(current)
        answers.mark_started(record.submission, current)
        await session.flush()
    return await _view(session, store, record)


@router.get(
    "/submissions/{submission_id}",
    response_model=MySubmissionOut,
    operation_id="getMySubmission",
    summary="作答视图（题目已剥离答案与解析）",
)
async def get_my_submission(
    submission_id: UUID, ctx: StudentCtx, session: Session, store: Store
) -> MySubmissionOut:
    """题目经白名单剥离（没有答案、解析、答案图），题图与作答照片签成 300 秒的 URL。"""
    record = await _mine(session, ctx, submission_id)
    return await _view(session, store, record)


@router.put(
    "/submissions/{submission_id}/answers",
    response_model=SaveAnswersOut,
    operation_id="saveMyAnswers",
    summary="保存作答草稿（只写变了的题）",
)
async def save_my_answers(
    submission_id: UUID, payload: SaveAnswersIn, ctx: StudentCtx, session: Session
) -> SaveAnswersOut:
    """每题的 ``choiceKeys``/``text`` 没给就不改、给 ``null``/空值就清空。

    关闭 409 ``assignment_closed``、过期 409 ``assignment_past_due``、已交卷 409 ``resource_not_writable``；
    拍照作答的作业存点选 / 文字 422 ``validation_failed``；题不在这份作业里、选项不存在、
    单选多于一个选项 422。
    """
    record = await _mine(session, ctx, submission_id, for_update=True)
    current = now()
    record.ensure_writable(current)
    drafts = [
        answers.AnswerDraft(
            question_id=draft.question_id,
            choice_keys=draft.choice_keys if "choice_keys" in draft.model_fields_set else answers.UNSET,
            text=draft.text if "text" in draft.model_fields_set else answers.UNSET,
        )
        for draft in payload.answers
    ]
    ensure_answer_allowed(
        mode=record.assignment.answer_mode,
        has_structured=answers.has_structured_content(drafts),
        has_images=False,
    )
    await answers.save_drafts(session, record=record, drafts=drafts, now=current)
    return SaveAnswersOut(saved_at=current)


@router.post(
    "/submissions/{submission_id}/answers/{question_id}/images",
    response_model=AnswerOut,
    operation_id="confirmAnswerImage",
    summary="确认一张作答照片的上传（每题最多 3 张）",
)
async def confirm_answer_image(
    submission_id: UUID,
    question_id: UUID,
    payload: ConfirmAnswerImageIn,
    ctx: StudentCtx,
    session: Session,
    store: Store,
) -> AnswerOut:
    """照 ``confirmPageUpload``：key 必须是这份提交、这道题的作答照片（否则 422 ``invalid_storage_key``）。

    对象 ``stat`` 不到 409 ``upload_not_completed``；超过 10 MB 413、不是图片 / 格式与声明不符 /
    宽高与声明不符 422——这几种都会先删掉对象。在线作答的作业 422 ``validation_failed``；
    第 4 张 422 ``answer_image_limit``。
    同一个 key 重复确认幂等。
    """
    parsed = parse_key(payload.key)
    if (
        not isinstance(parsed, SubmissionKey)
        or parsed.submission_id != submission_id
        or parsed.question_id != question_id
    ):
        raise InvalidStorageKeyError("key 与所属提交或题目不匹配")

    record = await _mine(session, ctx, submission_id, for_update=True)
    current = now()
    record.ensure_writable(current)
    ensure_answer_allowed(mode=record.assignment.answer_mode, has_structured=False, has_images=True)
    await answers.load_item(session, record, question_id)
    row = await answers.load_answer(session, submission_id=submission_id, question_id=question_id)
    keys = answers.image_keys_of(row)
    if payload.key in keys:
        return await answer_out(store, row)
    if len(keys) >= MAX_IMAGES_PER_ANSWER:
        raise AnswerImageLimitError()

    bucket = await authorize_key(session, ctx, parsed, write=True)
    await confirm_uploaded_image(
        store,
        payload.key,
        bucket=bucket,
        purpose=Purpose.SUBMISSION,
        declared_content_type=payload.content_type,
        declared_width=payload.width,
        declared_height=payload.height,
    )
    row = await answers.attach_image(
        session, record=record, question_id=question_id, row=row, key=payload.key, now=current
    )
    return await answer_out(store, row)


@router.delete(
    "/submissions/{submission_id}/answers/{question_id}/images",
    response_model=AnswerOut,
    operation_id="removeAnswerImage",
    summary="去掉一张作答照片",
)
async def remove_answer_image(
    submission_id: UUID,
    question_id: UUID,
    key: Annotated[str, Query()],
    ctx: StudentCtx,
    session: Session,
    store: Store,
) -> AnswerOut:
    """只去掉引用（没附过就原样返回，幂等）；对象由 ``jianti-admin gc-objects`` 回收。可写判定同保存草稿。"""
    record = await _mine(session, ctx, submission_id, for_update=True)
    current = now()
    record.ensure_writable(current)
    await answers.load_item(session, record, question_id)
    row = await answers.load_answer(session, submission_id=submission_id, question_id=question_id)
    row = await answers.detach_image(session, record=record, row=row, key=key, now=current)
    return await answer_out(store, row)


@router.post(
    "/submissions/{submission_id}/submit",
    response_model=SubmitResultOut,
    operation_id="submitMySubmission",
    summary="交卷：客观题立即判分，其余题进入自动给分",
)
async def submit_my_submission(
    submission_id: UUID,
    ctx: StudentCtx,
    session: Session,
    queue: Annotated[TaskQueuePort, Depends(task_queue)],
) -> SubmitResultOut:
    """不强制每题都答（空白按 0 分处理，R11）。重复交卷 409 ``resource_not_writable``；关闭 / 过期 409。"""
    result = await submit_submission(session, ctx=ctx, submission_id=submission_id, now=now())
    # 先让评分行与批改运行落库可见，再发信号（见模块 docstring）。
    await session.commit()
    if result.run_id is not None:
        try:
            await queue.enqueue_grading(tenant_id=ctx.tenant_id, run_id=result.run_id)
        except Exception:  # 信号只是加速，派发由 grading_dispatch_tick 兜底；不影响交卷结果
            logger.warning("批改信号发送失败，等待周期派发：run %s", result.run_id, exc_info=True)
    return SubmitResultOut(
        status=view_status(result.status),
        auto_scored_count=result.auto_scored_count,
        pending_count=result.pending_count,
    )


@router.get(
    "/submissions/{submission_id}/result",
    response_model=MyResultOut,
    operation_id="getMyResult",
    summary="我的成绩（教师发布后可见）",
)
async def get_my_result(submission_id: UUID, ctx: StudentCtx, session: Session, store: Store) -> MyResultOut:
    """没发布一律 404（与别人的 / 不存在的提交同一个响应）。含标准答案、解析、每题得分与评语；
    无标准答案的题不含答案。"""
    record = await _mine(session, ctx, submission_id)
    if record.submission.status is not SubmissionStatus.PUBLISHED:
        raise NotFoundError()
    items = await answers.load_submission_items(session, record)
    submitted = await answers.load_answers(session, submission_id=submission_id)
    scores = {
        score.question_id: score
        for score in (
            await session.execute(
                select(SubmissionScore).where(SubmissionScore.submission_id == submission_id)
            )
        ).scalars()
    }
    signer = await snapshot_signer(
        session, store, tenant_id=record.submission.tenant_id, snapshots=[item.snapshot for item in items]
    )
    return await my_result_out(store, record, items, submitted, scores, signer=signer)
