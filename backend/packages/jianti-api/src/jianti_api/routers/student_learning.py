"""``/student`` 的错题本与自主练习（docs/plan/13 Task 8，§4.1「学生」后九个端点）。

与作答 / 结果（``routers/student.py``，Task 5/7）同一个前缀、分开放（并行开发避免合并冲突）；两个模块的路径
没有重叠。本模块内的声明顺序：错题本三个 → ``GET /student/practice/options``（字面量）
→ ``GET /student/practice`` → ``POST /student/practice`` → ``GET /student/practice/{session_id}``
→ ``POST …/{session_id}/submit``——字面量路径在参数路径之前。

权限：错题本 ``MISTAKE_BOOK_VIEW``、练习 ``PRACTICE_SELF``（都只有学生 ●，其余角色 404）。「当前学生」一律经
``resolve_current_student`` / ``require_current_student``（R17）：没关联学生档案时列表类（错题列表、练习历史、
出题选项）返回空，单个资源与创建 404 ``student_not_linked``。每条查询都带 ``student_id``——别的学生的错题 /
练习一律 404。

隔离（R14）：出题、``practicable``、选项统计、以及出题之后的每一次读题 / 交卷，都过
``practice_repository.practice_pool_conditions`` 这一处定义——本租户校本库 + 平台公共题库（14 A5）、
有标准答案、单选 / 多选 /
填空、已入库，且不在这名学生任何一份未发布作业里（终审 A-I1，练习交卷会给标准答案）。
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Annotated, Any
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Response
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models.teaching import MistakeBook
from jianti_adapters.teaching import mistakes_repository, practice_repository
from jianti_adapters.teaching import retry_repository as retries
from jianti_adapters.teaching.answers_repository import load_my_submission
from jianti_adapters.teaching.practice_repository import PracticeAnswer, PracticeFilters
from jianti_adapters.teaching.question_snapshots import load_question_snapshots
from jianti_adapters.teaching.snapshots import SnapshotSigner, snapshot_signer
from jianti_adapters.teaching.students import require_current_student, resolve_current_student
from jianti_api.deps import get_session, require, storage
from jianti_api.retry_schemas import RetryOverviewOut, overview_out
from jianti_api.student_learning_schemas import (
    MistakeListParams,
    MistakeOut,
    PracticeCreateIn,
    PracticeOptionsOut,
    PracticeResultOut,
    PracticeSessionOut,
    PracticeSubmitIn,
    PracticeSummaryOut,
    mistake_out,
    options_out,
    result_out,
    revealed_question,
    session_out,
    summary_out,
)
from jianti_core.errors import NotFoundError, PracticeNoQuestionsError
from jianti_core.time import now
from jianti_core.types import TenantContext
from jianti_domains.enums import PracticeMode
from jianti_domains.identity.policy import Action
from jianti_domains.ports import StoragePort

router = APIRouter(prefix="/student", tags=["student"])

MistakeCtx = Annotated[TenantContext, Depends(require(Action.MISTAKE_BOOK_VIEW))]
PracticeCtx = Annotated[TenantContext, Depends(require(Action.PRACTICE_SELF))]
Session = Annotated[AsyncSession, Depends(get_session)]
Store = Annotated[StoragePort, Depends(storage)]


async def _signer(
    session: AsyncSession,
    store: StoragePort,
    ctx: TenantContext,
    snapshots: Sequence[tuple[UUID, dict[str, Any]]],
) -> SnapshotSigner:
    """这批快照的签名上下文（平台公共题的图在公开桶，docs/plan/14 A5）。"""
    return await snapshot_signer(
        session, store, tenant_id=ctx.tenant_id, snapshots=[snapshot for _question_id, snapshot in snapshots]
    )


# ── 错题本 ───────────────────────────────────────────────────────────────────


async def _mistake_out(
    session: AsyncSession, store: StoragePort, ctx: TenantContext, student_id: UUID, rows: list[MistakeBook]
) -> list[MistakeOut]:
    question_ids = [row.question_id for row in rows]
    snapshots = dict(
        await load_question_snapshots(session, tenant_id=ctx.tenant_id, question_ids=question_ids)
    )
    signer = await snapshot_signer(session, store, tenant_id=ctx.tenant_id, snapshots=snapshots.values())
    practicable = await practice_repository.practicable_question_ids(
        session, tenant_id=ctx.tenant_id, student_id=student_id, question_ids=question_ids
    )
    return [
        mistake_out(
            row,
            await revealed_question(signer, snapshots[row.question_id]),
            practicable=row.question_id in practicable,
        )
        for row in rows
        if row.question_id in snapshots
    ]


@router.get(
    "/mistakes",
    response_model=list[MistakeOut],
    operation_id="listMyMistakes",
    summary="我的错题本（最近答错的在前；默认不含已掌握）",
)
async def list_my_mistakes(
    ctx: MistakeCtx,
    session: Session,
    store: Store,
    params: Annotated[MistakeListParams, Query()],
) -> list[MistakeOut]:
    """题目带答案与解析（学生此刻已经看过得分）。``practicable`` 为假的错题（来自教师私人题、
    无标准答案、解答题……）只能在这里看，不能进「错题重做」。没关联学生档案返回空列表。
    """
    student = await resolve_current_student(session, ctx)
    if student is None:
        return []
    rows = await mistakes_repository.list_mistakes(
        session, tenant_id=ctx.tenant_id, student_id=student.id, include_mastered=params.include_mastered
    )
    return await _mistake_out(session, store, ctx, student.id, rows)


@router.delete(
    "/mistakes/{question_id}",
    status_code=204,
    response_class=Response,
    operation_id="removeMyMistake",
    summary="从错题本移除一道题",
)
async def remove_my_mistake(question_id: UUID, ctx: MistakeCtx, session: Session) -> Response:
    """删行；以后再做错会重新入本、从 1 次算起。不在自己的错题本里 → 404。"""
    student = await require_current_student(session, ctx)
    await mistakes_repository.remove_mistake(
        session, tenant_id=ctx.tenant_id, student_id=student.id, question_id=question_id
    )
    return Response(status_code=204)


@router.post(
    "/mistakes/{question_id}/mastered",
    response_model=MistakeOut,
    operation_id="markMistakeMastered",
    summary="把一道错题标记为已掌握",
)
async def mark_mistake_mastered(
    question_id: UUID, ctx: MistakeCtx, session: Session, store: Store
) -> MistakeOut:
    """置 ``masteredAt``（已掌握的保持原时刻）；之后再做错会回到未掌握。不在自己的错题本里 → 404。"""
    student = await require_current_student(session, ctx)
    row = await mistakes_repository.mark_mastered(
        session, tenant_id=ctx.tenant_id, student_id=student.id, question_id=question_id, now=now()
    )
    items = await _mistake_out(session, store, ctx, student.id, [row])
    if not items:
        raise NotFoundError()
    return items[0]


# ── 练习 ─────────────────────────────────────────────────────────────────────


@router.get(
    "/practice/options",
    response_model=PracticeOptionsOut,
    operation_id="getPracticeOptions",
    summary="自主练习的出题选项（知识点、学科、学段、可重做的错题数）",
)
async def get_practice_options(ctx: PracticeCtx, session: Session) -> PracticeOptionsOut:
    """只统计能进练习的题（本校校本库、有标准答案、单选 / 多选 / 填空、已入库）。没关联学生档案返回全空。"""
    student = await resolve_current_student(session, ctx)
    if student is None:
        return options_out(None)
    return options_out(
        await practice_repository.practice_options(session, tenant_id=ctx.tenant_id, student_id=student.id)
    )


@router.get(
    "/practice",
    response_model=list[PracticeSummaryOut],
    operation_id="listMyPractice",
    summary="我的练习记录（最近的在前，至多 100 条）",
)
async def list_my_practice(ctx: PracticeCtx, session: Session) -> list[PracticeSummaryOut]:
    """没关联学生档案返回空列表。``status``：``in_progress`` 从未交卷、``awaiting_confirm`` 第一轮已交且有填空
    等自判、``completed`` 已结束。
    """
    student = await resolve_current_student(session, ctx)
    if student is None:
        return []
    rows = await practice_repository.list_sessions(session, tenant_id=ctx.tenant_id, student_id=student.id)
    return [summary_out(row) for row in rows]


@router.post(
    "/practice",
    response_model=PracticeSessionOut,
    status_code=201,
    operation_id="createPracticeSession",
    summary="开始一次自主练习（按知识点 / 错题重做 / 随机）",
)
async def create_practice_session(
    payload: PracticeCreateIn, ctx: PracticeCtx, session: Session, store: Store
) -> PracticeSessionOut:
    """只出本校校本库里有标准答案、已入库的单选 / 多选 / 填空题；``by_mistake`` 只出自己错题本里
    未掌握、且满足同样条件的题（来自教师私人题的错题不能练）。一道都没有 → 422 ``practice_no_questions``。
    题目不含答案与解析。
    """
    student = await require_current_student(session, ctx)
    filters = PracticeFilters(tags=tuple(payload.tags or ()), subject=payload.subject, stage=payload.stage)
    if payload.mode is PracticeMode.BY_MISTAKE:
        question_ids = await practice_repository.draw_mistake_questions(
            session,
            tenant_id=ctx.tenant_id,
            student_id=student.id,
            filters=filters,
            question_ids=payload.question_ids,
            limit=payload.count,
        )
    else:
        question_ids = await practice_repository.draw_questions(
            session, tenant_id=ctx.tenant_id, student_id=student.id, filters=filters, limit=payload.count
        )
    if not question_ids:
        raise PracticeNoQuestionsError()

    row = await practice_repository.create_session(
        session,
        tenant_id=ctx.tenant_id,
        student_id=student.id,
        mode=payload.mode,
        filters_json=payload.model_dump(mode="json", by_alias=True, exclude={"mode"}),
        question_ids=question_ids,
        now=now(),
    )
    snapshots = await load_question_snapshots(session, tenant_id=ctx.tenant_id, question_ids=question_ids)
    return await session_out(await _signer(session, store, ctx, snapshots), row, snapshots)


@router.get(
    "/practice/{session_id}",
    response_model=PracticeSessionOut,
    operation_id="getPracticeSession",
    summary="一次练习的题目（交过卷的带结果）",
)
async def get_practice_session(
    session_id: UUID, ctx: PracticeCtx, session: Session, store: Store
) -> PracticeSessionOut:
    """题目不含答案与解析；交过卷才带 ``results``（标准答案与解析在那里）与 ``answers``（自己交过的作答，
    刷新后停在「等你确认」时回显）。不是自己的练习 → 404。
    出题之后被移出练习可见集合的题（比如改成了私人题）不再显示，结果与作答里也一并去掉。
    """
    student = await require_current_student(session, ctx)
    row = await practice_repository.get_session(
        session, tenant_id=ctx.tenant_id, student_id=student.id, session_id=session_id
    )
    snapshots = await practice_repository.load_session_snapshots(session, tenant_id=ctx.tenant_id, row=row)
    return await session_out(await _signer(session, store, ctx, snapshots), row, snapshots)


@router.post(
    "/practice/{session_id}/submit",
    response_model=PracticeResultOut,
    operation_id="submitPractice",
    summary="交练习：选择题与填空自动判，判不出的填空看标准答案自判",
)
async def submit_practice(
    session_id: UUID, payload: PracticeSubmitIn, ctx: PracticeCtx, session: Session
) -> PracticeResultOut:
    """返回每题对错、标准答案与解析；做错的题进错题本（``source = practice``）。填空归一化后不相等且没带
    ``selfJudgedCorrect`` → ``needsSelfJudge``、不入本、会话不结束：看过标准答案后再交一次，只补自判（作答内容
    第一轮就已锁定）。全部判定后 ``score`` = 做对题数 / 总题数 × 100，会话结束；再交 409
    ``resource_not_writable``。练习不计入成绩。
    """
    student = await require_current_student(session, ctx)
    opened = await practice_repository.get_session(
        session, tenant_id=ctx.tenant_id, student_id=student.id, session_id=session_id
    )
    if opened.assignment_id is not None:
        # 13c R6：交后重练在交卷处再查一次解锁（老师中途收紧策略时不让交）。
        record = await retries.record_for_assignment(
            session, tenant_id=ctx.tenant_id, student_id=student.id, assignment_id=opened.assignment_id
        )
        retries.ensure_unlocked(retries.state_for(record, now()))
    _, outcome = await practice_repository.submit_practice(
        session,
        tenant_id=ctx.tenant_id,
        student_id=student.id,
        session_id=session_id,
        answers=[
            PracticeAnswer(
                question_id=answer.question_id,
                choice_keys=None if answer.choice_keys is None else tuple(answer.choice_keys),
                text=answer.text,
                self_judged_correct=answer.self_judged_correct,
            )
            for answer in payload.answers
        ],
        now=now(),
    )
    return result_out(outcome)


# ── 交后重练（13c）──────────────────────────────────────────────────────────


@router.get(
    "/assignments/{submission_id}/retries",
    response_model=RetryOverviewOut,
    operation_id="getMyRetries",
    summary="这份作业的重练记录与是否已解锁",
)
async def get_my_retries(submission_id: UUID, ctx: PracticeCtx, session: Session) -> RetryOverviewOut:
    """别人的提交 / 不存在 → 404。未解锁也能看到设置和历史（历史可能为空）。"""
    student = await require_current_student(session, ctx)
    record = await load_my_submission(
        session, tenant_id=ctx.tenant_id, student_id=student.id, submission_id=submission_id
    )
    rows = await retries.list_attempts(
        session, tenant_id=ctx.tenant_id, student_id=student.id, assignment_id=record.assignment.id
    )
    return overview_out(record.assignment, retries.state_for(record, now()), rows)


@router.post(
    "/assignments/{submission_id}/retries",
    response_model=PracticeSessionOut,
    operation_id="startMyRetry",
    summary="开始一次重练（有没交完的就续做）",
)
async def start_my_retry(
    submission_id: UUID, ctx: PracticeCtx, session: Session, store: Store
) -> PracticeSessionOut:
    """要求：老师开着重练 ∧ 已交卷 ∧ 答案已公布，否则 409 ``retry_unavailable``（``extra.reason``）。
    题目不含答案；交卷后才带结果。
    """
    student = await require_current_student(session, ctx)
    record = await load_my_submission(
        session,
        tenant_id=ctx.tenant_id,
        student_id=student.id,
        submission_id=submission_id,
        for_update=True,
    )
    current = now()
    retries.ensure_unlocked(retries.state_for(record, current))
    row = await retries.open_or_resume(session, record=record, now=current)
    snapshots = await practice_repository.load_session_snapshots(session, tenant_id=ctx.tenant_id, row=row)
    return await session_out(await _signer(session, store, ctx, snapshots), row, snapshots)
