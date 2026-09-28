"""``/assignments``：教师布置作业（docs/plan/13 Task 4，§4.1「作业」前六个端点）。

路由声明顺序（字面量路径在参数路径之前）：``GET /assignments/preview`` → ``GET /assignments``
→ ``POST /assignments`` → ``GET /assignments/{assignment_id}`` → ``POST …/close`` →
``POST …/reopen``。

权限一律 ``ASSIGNMENT_CREATE``（只有教师 ◐）；「仅任教班级」由 ``taught_class_ids`` +
``can_assign_to``（布置）/「至少任教其中一个班」（读、关闭、重新开放，R21）补上，不满足一律
404。学校管理员本阶段只开放报表端点（Task 7）。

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

from jianti_adapters.teaching import assignments_repository as repo
from jianti_adapters.teaching.snapshots import build_assignment_items
from jianti_adapters.teaching.students import taught_class_ids
from jianti_api.deps import get_session, require, storage
from jianti_api.pagination import Page as PageResult
from jianti_api.pagination import Pagination, parse_sort
from jianti_api.teaching_schemas import (
    AssignmentCreateIn,
    AssignmentDetailOut,
    AssignmentListParams,
    AssignmentPreviewOut,
    AssignmentSummaryOut,
    detail_out,
    preview_out,
    summary_out,
)
from jianti_core.errors import AssignmentMissingAnswersError, NotFoundError, ValidationError
from jianti_core.time import now
from jianti_core.types import TenantContext
from jianti_domains.enums import AssignmentStatus
from jianti_domains.identity.policy import Action
from jianti_domains.ports import StoragePort
from jianti_domains.teaching.access import can_assign_to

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
    return await detail_out(store, summary, items)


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
