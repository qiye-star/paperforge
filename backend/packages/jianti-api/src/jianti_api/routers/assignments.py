"""``/assignments``：教师布置作业（docs/plan/13 Task 4，§4.1「作业」前六个端点）。

路由声明顺序（字面量路径在参数路径之前）：``GET /assignments/preview`` → ``GET /assignments``
→ ``POST /assignments`` → ``GET /assignments/{assignment_id}`` → ``POST …/close`` →
``POST …/reopen``；Task 7 追加的 ``…/report``、``…/submissions``、``…/questions/{question_id}/answers``、
``…/questions/{question_id}/adopt``、``…/publish`` 段数或末段字面量各不相同，互不冲突。

权限一律 ``ASSIGNMENT_CREATE``（只有教师 ◐）；「仅任教班级」由 ``taught_class_ids`` +
``can_assign_to``（布置）/「至少任教其中一个班」（读、关闭、重新开放，R21）补上，不满足一律
404。学校管理员本阶段只开放报表端点（Task 7，见文件末尾「批改台与报表」一段）。

``createAssignment`` 的流程（一个请求事务）：任教且未归档的班级 → 取快照
（``build_assignment_items``，试卷不存在 404）→ 空卷 422 → 缺答案未确认 409 →
``create_assignment`` 写四张表（作业码 SAVEPOINT 重试，见
``jianti_adapters.teaching.assignments_repository``）。任何一步失败都在写入之前，事务里一行不留。
"""

from __future__ import annotations

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models.teaching import Assignment
from jianti_adapters.teaching import answers_repository as answers_repo
from jianti_adapters.teaching import assignments_repository as repo
from jianti_adapters.teaching import report_repository as report_repo
from jianti_adapters.teaching import retry_repository as retries
from jianti_adapters.teaching import review_repository as review
from jianti_adapters.teaching.snapshots import build_assignment_items, snapshot_signer
from jianti_adapters.teaching.students import taught_class_ids
from jianti_api.deps import get_session, require, storage
from jianti_api.pagination import Page as PageResult
from jianti_api.pagination import Pagination, parse_sort
from jianti_api.retry_schemas import (
    RetryQuestionStatOut,
    RetrySettingsIn,
    RetryStudentDetailOut,
    RetryStudentRowOut,
    attempt_detail_out,
    question_stat_out,
    student_row_out,
)
from jianti_api.student_schemas import answer_out
from jianti_api.teaching_schemas import (
    AdoptedOut,
    AssignmentCreateIn,
    AssignmentDetailOut,
    AssignmentListParams,
    AssignmentPreviewOut,
    AssignmentReportOut,
    AssignmentSummaryOut,
    JoinCodeIn,
    PublishIn,
    PublishOut,
    QuestionAnswerOut,
    QuestionAnswersOut,
    SubmissionRowOut,
    detail_out,
    item_out,
    preview_out,
    publish_out,
    report_out,
    review_student_out,
    score_out,
    submission_row_out,
    summary_out,
)
from jianti_core.errors import AssignmentMissingAnswersError, NotFoundError, ValidationError
from jianti_core.time import now
from jianti_core.types import Role, TenantContext
from jianti_domains.enums import AssignmentStatus, SubmissionStatus
from jianti_domains.identity.policy import Action
from jianti_domains.ports import StoragePort
from jianti_domains.teaching.access import can_assign_to, can_view_report

router = APIRouter(prefix="/assignments", tags=["assignments"])

TeacherCtx = Annotated[TenantContext, Depends(require(Action.ASSIGNMENT_CREATE))]
Session = Annotated[AsyncSession, Depends(get_session)]


@router.get(
    "/preview",
    response_model=AssignmentPreviewOut,
    operation_id="previewAssignment",
    summary="布置前预览：题数、总分、缺标准答案的题号、解答题数",
)
async def preview_assignment(
    paper_id: Annotated[UUID, Query(alias="paperId")],
    ctx: TeacherCtx,
    session: Session,
) -> AssignmentPreviewOut:
    """与布置时写入的快照同一套取数（卷面题序、0 分题按 1 分计）。试卷不存在 / 跨租户 404。"""
    items = await build_assignment_items(session, tenant_id=ctx.tenant_id, paper_id=paper_id)
    return preview_out(repo.preview_items(items))


@router.get(
    "",
    response_model=PageResult[AssignmentSummaryOut],
    operation_id="listAssignments",
    summary="我的作业列表（进行中 → 草稿 → 已结束，再按更新时间降序）",
)
async def list_assignments(
    ctx: TeacherCtx,
    session: Session,
    params: Annotated[AssignmentListParams, Query()],
) -> PageResult[AssignmentSummaryOut]:
    """只含至少一个班是自己任教的作业；班级与各状态计数只算任教班级（R21）。排序固定，不接受 ``sort``。"""
    parse_sort(params.sort, allowed=frozenset())
    taught = await taught_class_ids(session, ctx)
    total, summaries = await repo.list_assignments(
        session,
        tenant_id=ctx.tenant_id,
        taught=taught,
        status=params.status,
        page=params.page,
        page_size=params.page_size,
    )
    return PageResult[AssignmentSummaryOut](
        items=[summary_out(summary) for summary in summaries],
        pagination=Pagination.build(params, total=total),
    )


@router.post(
    "",
    response_model=AssignmentSummaryOut,
    status_code=201,
    operation_id="createAssignment",
    summary="把试卷布置给任教班级（每名学生一份提交）",
)
async def create_assignment(
    payload: AssignmentCreateIn,
    ctx: TeacherCtx,
    session: Session,
) -> AssignmentSummaryOut:
    """班级必须都是自己任教且未归档的（否则整批 404）；空卷 422 ``validation_failed``；有缺标准答案的题且
    ``acknowledgeMissingAnswers`` 为假 → 409 ``assignment_missing_answers``（``extra.missingAnswerCount``）；
    作业码连撞 10 次 → 503 ``assignment_code_exhausted``。同时在几个被选班里的学生只在 ``classIds`` 最靠前的
    班下建一份提交（R16）。
    """
    taught = await taught_class_ids(session, ctx)
    if not can_assign_to(ctx, taught_class_ids=taught, class_ids=payload.class_ids):
        raise NotFoundError()
    await repo.ensure_assignable_classes(session, tenant_id=ctx.tenant_id, class_ids=payload.class_ids)

    items = await build_assignment_items(session, tenant_id=ctx.tenant_id, paper_id=payload.paper_id)
    if not items:
        raise ValidationError("试卷中没有题目", reason="empty_paper")
    preview = repo.preview_items(items)
    if preview.missing_answer_numbers and not payload.acknowledge_missing_answers:
        raise AssignmentMissingAnswersError(missing_answer_count=len(preview.missing_answer_numbers))

    assignment_id = await repo.create_assignment(
        session,
        tenant_id=ctx.tenant_id,
        created_by=ctx.user_id,
        paper_id=payload.paper_id,
        title=payload.title,
        class_ids=payload.class_ids,
        due_at=payload.due_at,
        answer_mode=payload.answer_mode,
        partial_credit_multiple=payload.partial_credit_multiple,
        items=items,
        now=now(),
        retry_enabled=payload.retry_enabled,
        retry_reveal=payload.retry_reveal,
        retry_question_mode=payload.retry_question_mode,
    )
    assignment = await repo.load_visible_assignment(
        session, tenant_id=ctx.tenant_id, taught=taught, assignment_id=assignment_id
    )
    [summary] = await repo.summarize_assignments(
        session, tenant_id=ctx.tenant_id, taught=taught, assignments=[assignment]
    )
    return summary_out(summary)


@router.get(
    "/{assignment_id}",
    response_model=AssignmentDetailOut,
    operation_id="getAssignment",
    summary="作业详情：摘要 + 题目快照（含答案与解析，题图已签名）",
)
async def get_assignment(
    assignment_id: UUID,
    ctx: TeacherCtx,
    session: Session,
    store: Annotated[StoragePort, Depends(storage)],
) -> AssignmentDetailOut:
    """至少任教其中一个班才可见，否则 404（R21）。"""
    taught = await taught_class_ids(session, ctx)
    assignment = await repo.load_visible_assignment(
        session, tenant_id=ctx.tenant_id, taught=taught, assignment_id=assignment_id
    )
    [summary] = await repo.summarize_assignments(
        session, tenant_id=ctx.tenant_id, taught=taught, assignments=[assignment]
    )
    items = await repo.load_items(session, tenant_id=ctx.tenant_id, assignment_id=assignment.id)
    signer = await snapshot_signer(
        session, store, tenant_id=ctx.tenant_id, snapshots=[item.snapshot for item in items]
    )
    return await detail_out(signer, summary, items)


async def _set_status(
    session: AsyncSession, ctx: TenantContext, assignment_id: UUID, status: AssignmentStatus
) -> AssignmentSummaryOut:
    taught = await taught_class_ids(session, ctx)
    assignment = await repo.load_visible_assignment(
        session, tenant_id=ctx.tenant_id, taught=taught, assignment_id=assignment_id, for_update=True
    )
    await repo.set_assignment_status(session, assignment=assignment, status=status, now=now())
    [summary] = await repo.summarize_assignments(
        session, tenant_id=ctx.tenant_id, taught=taught, assignments=[assignment]
    )
    return summary_out(summary)


@router.post(
    "/{assignment_id}/close",
    response_model=AssignmentSummaryOut,
    operation_id="closeAssignment",
    summary="结束作业（学生不能再作答，教师不能再改分；仍可发布）",
)
async def close_assignment(assignment_id: UUID, ctx: TeacherCtx, session: Session) -> AssignmentSummaryOut:
    """重复调用幂等。至少任教其中一个班，否则 404。"""
    return await _set_status(session, ctx, assignment_id, AssignmentStatus.CLOSED)


@router.post(
    "/{assignment_id}/reopen",
    response_model=AssignmentSummaryOut,
    operation_id="reopenAssignment",
    summary="重新开放已结束的作业",
)
async def reopen_assignment(assignment_id: UUID, ctx: TeacherCtx, session: Session) -> AssignmentSummaryOut:
    """``→ active``，重复调用幂等。至少任教其中一个班，否则 404。"""
    return await _set_status(session, ctx, assignment_id, AssignmentStatus.ACTIVE)


@router.put(
    "/{assignment_id}/join-code",
    response_model=AssignmentSummaryOut,
    operation_id="setAssignmentJoinCode",
    summary="开 / 关学生凭作业码领这份作业（已领到的学生不受影响）",
)
async def set_join_code(
    assignment_id: UUID, body: JoinCodeIn, ctx: TeacherCtx, session: Session
) -> AssignmentSummaryOut:
    """幂等。至少任教其中一个班，否则 404。"""
    taught = await taught_class_ids(session, ctx)
    assignment = await repo.load_visible_assignment(
        session, tenant_id=ctx.tenant_id, taught=taught, assignment_id=assignment_id, for_update=True
    )
    await repo.set_join_code_enabled(session, assignment=assignment, enabled=body.enabled, now=now())
    [summary] = await repo.summarize_assignments(
        session, tenant_id=ctx.tenant_id, taught=taught, assignments=[assignment]
    )
    return summary_out(summary)


@router.put(
    "/{assignment_id}/retry-settings",
    response_model=AssignmentSummaryOut,
    operation_id="setAssignmentRetrySettings",
    summary="改交后重练的设置：开关、答案何时公布、原题 / 换题",
)
async def set_retry_settings(
    assignment_id: UUID, body: RetrySettingsIn, ctx: TeacherCtx, session: Session
) -> AssignmentSummaryOut:
    """幂等。至少任教其中一个班，否则 404。已开始的重练只受之后的读取影响（公布时刻是读时算的）。"""
    taught = await taught_class_ids(session, ctx)
    assignment = await repo.load_visible_assignment(
        session, tenant_id=ctx.tenant_id, taught=taught, assignment_id=assignment_id, for_update=True
    )
    await repo.set_retry_settings(
        session,
        assignment=assignment,
        enabled=body.enabled,
        reveal=body.reveal,
        question_mode=body.question_mode,
        now=now(),
    )
    [summary] = await repo.summarize_assignments(
        session, tenant_id=ctx.tenant_id, taught=taught, assignments=[assignment]
    )
    return summary_out(summary)


# ── 批改台与报表（Task 7）────────────────────────────────────────────────────
#
# 批改类端点（提交列表、按题目视图、整题采纳、发布）权限是 ``SUBMISSION_GRADE``（只有教师 ◐），
# 范围 = 作业的班 ∩ 任教班级；报表是 ``SUBMISSION_VIEW_OTHERS``：教师同上，学校管理员看本校全部班（R21）。
# ``?classId=`` 不在范围里一律 404。

GraderCtx = Annotated[TenantContext, Depends(require(Action.SUBMISSION_GRADE))]
ReportCtx = Annotated[TenantContext, Depends(require(Action.SUBMISSION_VIEW_OTHERS))]
ClassFilter = Annotated[UUID | None, Query(alias="classId")]


def _narrow(scope: frozenset[UUID], class_id: UUID | None) -> frozenset[UUID]:
    if class_id is None:
        return scope
    if class_id not in scope:
        raise NotFoundError()
    return frozenset({class_id})


async def _grading_scope(
    session: AsyncSession, ctx: TenantContext, assignment_id: UUID, class_id: UUID | None
) -> tuple[Assignment, frozenset[UUID]]:
    """任教教师可见的作业 + 批改范围（作业的班 ∩ 任教班级，可再缩到一个班）。"""
    taught = await taught_class_ids(session, ctx)
    assignment = await repo.load_visible_assignment(
        session, tenant_id=ctx.tenant_id, taught=taught, assignment_id=assignment_id
    )
    _, assignment_classes = await report_repo.load_assignment_classes(
        session, tenant_id=ctx.tenant_id, assignment_id=assignment.id
    )
    return assignment, _narrow(assignment_classes & taught, class_id)


@router.get(
    "/{assignment_id}/report",
    response_model=AssignmentReportOut,
    operation_id="getAssignmentReport",
    summary="班级报表：学生得分率、每题正确率、知识点、薄弱题",
)
async def get_assignment_report(
    assignment_id: UUID,
    ctx: ReportCtx,
    session: Session,
    class_id: ClassFilter = None,
) -> AssignmentReportOut:
    """只统计已复核 / 已发布的提交（R23）；教师只含任教班级，学校管理员含本校全部班级。
    教师一个班都没任教、``classId`` 不在可见范围 → 404。
    """
    assignment, assignment_classes = await report_repo.load_assignment_classes(
        session, tenant_id=ctx.tenant_id, assignment_id=assignment_id
    )
    taught = await taught_class_ids(session, ctx)
    if not can_view_report(ctx, taught_class_ids=taught, assignment_class_ids=assignment_classes):
        raise NotFoundError()
    scope = assignment_classes & taught if ctx.role is Role.TEACHER else assignment_classes
    report = await report_repo.load_report(session, assignment=assignment, class_ids=_narrow(scope, class_id))
    return report_out(report)


@router.get(
    "/{assignment_id}/submissions",
    response_model=list[SubmissionRowOut],
    operation_id="listAssignmentSubmissions",
    summary="批改台·按学生：任教班级的全部提交与待处理数",
)
async def list_assignment_submissions(
    assignment_id: UUID,
    ctx: GraderCtx,
    session: Session,
    class_id: ClassFilter = None,
) -> list[SubmissionRowOut]:
    """按班名、学号排序；含没交的提交（纸质作业可由教师逐题录分，R3）。"""
    assignment, scope = await _grading_scope(session, ctx, assignment_id, class_id)
    rows = await review.list_submission_rows(
        session, tenant_id=ctx.tenant_id, assignment_id=assignment.id, class_ids=scope
    )
    return [submission_row_out(row) for row in rows]


@router.get(
    "/{assignment_id}/questions/{question_id}/answers",
    response_model=QuestionAnswersOut,
    operation_id="listQuestionAnswers",
    summary="批改台·按题目：这道题每名学生的作答与得分",
)
async def list_question_answers(
    assignment_id: UUID,
    question_id: UUID,
    ctx: GraderCtx,
    session: Session,
    store: Annotated[StoragePort, Depends(storage)],
    class_id: ClassFilter = None,
) -> QuestionAnswersOut:
    """题目快照含答案；作答照片签成 300 秒的 URL。题不在这份作业里 404。"""
    assignment, scope = await _grading_scope(session, ctx, assignment_id, class_id)
    item = await review.load_assignment_item(
        session, tenant_id=ctx.tenant_id, assignment_id=assignment.id, question_id=question_id
    )
    rows = await review.list_submission_rows(
        session, tenant_id=ctx.tenant_id, assignment_id=assignment.id, class_ids=scope
    )
    result: list[QuestionAnswerOut] = []
    for row in rows:
        submission_id = row.submission.id
        answer = await answers_repo.load_answer(session, submission_id=submission_id, question_id=question_id)
        scores = await review.load_scores(session, submission_id=submission_id)
        result.append(
            QuestionAnswerOut(
                submission_id=submission_id,
                student=review_student_out(row.student),
                status=row.submission.status,
                answer=await answer_out(store, answer),
                score=score_out(scores.get(question_id)),
            )
        )
    signer = await snapshot_signer(session, store, tenant_id=ctx.tenant_id, snapshots=[item.snapshot])
    return QuestionAnswersOut(item=await item_out(signer, item), answers=result)


@router.post(
    "/{assignment_id}/questions/{question_id}/adopt",
    response_model=AdoptedOut,
    operation_id="adoptQuestionAiScores",
    summary="整题一键采纳：这道题所有还没确认的自动给分",
)
async def adopt_question_ai_scores(
    assignment_id: UUID, question_id: UUID, ctx: GraderCtx, session: Session
) -> AdoptedOut:
    """只确认 ``gradedBy = ai`` 且有自动给分分数的行；教师改过的分不动。

    作业已结束 409 ``assignment_closed``。
    """
    assignment, scope = await _grading_scope(session, ctx, assignment_id, None)
    await review.load_assignment_item(
        session, tenant_id=ctx.tenant_id, assignment_id=assignment.id, question_id=question_id
    )
    submissions = await review.lock_submissions(
        session, tenant_id=ctx.tenant_id, assignment_id=assignment.id, class_ids=scope
    )
    adopted = await review.adopt_question(
        session, assignment=assignment, submissions=submissions, question_id=question_id, now=now()
    )
    return AdoptedOut(adopted=adopted)


@router.post(
    "/{assignment_id}/publish",
    response_model=PublishOut,
    operation_id="publishAssignment",
    summary="发布成绩（只发已复核的提交）",
)
async def publish_assignment(
    assignment_id: UUID, payload: PublishIn, ctx: GraderCtx, session: Session
) -> PublishOut:
    """``submissionIds`` 缺省 = 任教班级里还没发布的全部提交。只发布已复核的，其余进 ``skipped``
    （``reason = not_reviewed``），不因个别未复核整批失败。任何一个 id 不在任教范围内 → 整批 404。
    作业已结束也能发布（发布不改分）。发布时错题自动进学生的错题本。
    """
    assignment, scope = await _grading_scope(session, ctx, assignment_id, None)
    submissions = await review.lock_submissions(
        session,
        tenant_id=ctx.tenant_id,
        assignment_id=assignment.id,
        class_ids=scope,
        submission_ids=payload.submission_ids,
    )
    if payload.submission_ids is None:
        submissions = [item for item in submissions if item.status is not SubmissionStatus.PUBLISHED]
    result = await review.publish(session, assignment=assignment, submissions=submissions, now=now())
    return publish_out(result)


# ── 交后重练：教师只读视图（13c，不受答案公布策略限制）──────────────────────────────


async def _retry_scope(
    session: AsyncSession, ctx: TenantContext, assignment_id: UUID, class_id: UUID | None
) -> tuple[Assignment, frozenset[UUID]]:
    """同报表：教师 = 作业的班 ∩ 任教班级，学校管理员 = 作业的全部班；``classId`` 不在范围 404。"""
    assignment, assignment_classes = await report_repo.load_assignment_classes(
        session, tenant_id=ctx.tenant_id, assignment_id=assignment_id
    )
    taught = await taught_class_ids(session, ctx)
    if not can_view_report(ctx, taught_class_ids=taught, assignment_class_ids=assignment_classes):
        raise NotFoundError()
    scope = assignment_classes & taught if ctx.role is Role.TEACHER else assignment_classes
    return assignment, _narrow(scope, class_id)


@router.get(
    "/{assignment_id}/retries",
    response_model=list[RetryStudentRowOut],
    operation_id="listAssignmentRetries",
    summary="重练汇总：范围内每名学生的重练次数与成绩（只读，练习成绩不计入作业成绩）",
)
async def list_assignment_retries(
    assignment_id: UUID, ctx: ReportCtx, session: Session, class_id: ClassFilter = None
) -> list[RetryStudentRowOut]:
    assignment, scope = await _retry_scope(session, ctx, assignment_id, class_id)
    rows = await retries.teacher_summary(
        session, tenant_id=ctx.tenant_id, assignment_id=assignment.id, class_ids=sorted(scope)
    )
    return [student_row_out(row) for row in rows]


@router.get(
    "/{assignment_id}/retries/questions",
    response_model=list[RetryQuestionStatOut],
    operation_id="listAssignmentRetryQuestionStats",
    summary="重练每题正确率（按原题位置汇总）",
)
async def list_assignment_retry_question_stats(
    assignment_id: UUID, ctx: ReportCtx, session: Session, class_id: ClassFilter = None
) -> list[RetryQuestionStatOut]:
    assignment, scope = await _retry_scope(session, ctx, assignment_id, class_id)
    stats = await retries.teacher_question_stats(
        session, tenant_id=ctx.tenant_id, assignment=assignment, class_ids=sorted(scope)
    )
    return [question_stat_out(stat) for stat in stats]


@router.get(
    "/{assignment_id}/retries/students/{student_id}",
    response_model=RetryStudentDetailOut,
    operation_id="getAssignmentStudentRetries",
    summary="某名学生的全部重练：逐题作答、对错、标准答案与解析",
)
async def get_assignment_student_retries(
    assignment_id: UUID,
    student_id: UUID,
    ctx: ReportCtx,
    session: Session,
    store: Annotated[StoragePort, Depends(storage)],
) -> RetryStudentDetailOut:
    """学生不在范围内的班级里（或没有这份作业的提交）→ 404。"""
    assignment, scope = await _retry_scope(session, ctx, assignment_id, None)
    student = await retries.in_scope_student(
        session,
        tenant_id=ctx.tenant_id,
        assignment_id=assignment.id,
        student_id=student_id,
        class_ids=sorted(scope),
    )
    details = []
    for row in await retries.teacher_student_attempts(
        session, tenant_id=ctx.tenant_id, assignment_id=assignment.id, student_id=student.id
    ):
        snapshots = await retries.load_retry_snapshots(
            session, tenant_id=ctx.tenant_id, row=row, enforce_visible=False
        )
        signer = await snapshot_signer(
            session, store, tenant_id=ctx.tenant_id, snapshots=[snapshot for _qid, snapshot in snapshots]
        )
        details.append(await attempt_detail_out(signer, row, snapshots))
    return RetryStudentDetailOut(student_id=student.id, name=student.name, attempts=details)
