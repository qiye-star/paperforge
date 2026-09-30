"""``/school/questions*``、``/school/contributions``：校管的校本库管理（阶段 14 C3）。

全部 ``require(QUESTION_MODERATE_SCHOOL)``（只有学校管理员是 ●）：``QUESTION_SEARCH_SCHOOL`` 教师也是 ●，
拿它做闸门教师会看到全校列表，所以列表也用管理动作。教师 / 学生 / 别校一律 404。

下架只把 ``visibility`` 改回 ``private``，不删；已进卷、已布置的题读取不看可见性（R5），不受影响。
字面量路径（``/school/questions/takedown``）声明在 ``/school/questions/{question_id}`` 之前。
"""

from __future__ import annotations

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from pydantic import Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.bank.school_bank import (
    contributions_by_creator,
    creator_facts,
    get_school_question,
    list_school_questions,
    takedown_school_questions,
)
from jianti_adapters.bank.trace import trace_own_school_question
from jianti_adapters.db.enums import MembershipRole
from jianti_adapters.db.models.bank import QuestionAsset
from jianti_adapters.db.models.identity import TenantMember, User
from jianti_api.audit import audit
from jianti_api.deps import get_session, require, storage
from jianti_api.pagination import Page, PageParams, Pagination
from jianti_api.question_schemas import build_question_out, load_question_tags
from jianti_api.routers.questions import _assets_out
from jianti_api.school_bank_schemas import (
    STEM_PREVIEW_CHARS,
    ContributionOut,
    ContributionsOut,
    SchoolQuestionDetailOut,
    SchoolQuestionOut,
    TakedownIn,
    TakedownOut,
)
from jianti_api.trace_schemas import trace_out
from jianti_core.errors import NotFoundError
from jianti_core.types import TenantContext
from jianti_domains.audit import AuditAction
from jianti_domains.bank.trace import source_label
from jianti_domains.identity.policy import Action
from jianti_domains.ports import StoragePort
from jianti_domains.taxonomy import EducationStage

router = APIRouter(prefix="/school", tags=["school"])


class SchoolQuestionListParams(PageParams):
    #: 按有效创建者筛（``COALESCE(questions.created_by, documents.created_by)``）。
    teacher_id: UUID | None = None
    #: 题干关键词（子串，忽略大小写；``%``/``_`` 当字面量）。
    q: str | None = Field(default=None, max_length=100)
    subject: str | None = None
    stage: EducationStage | None = None


async def _display_names(session: AsyncSession, user_ids: set[UUID]) -> dict[UUID, str]:
    if not user_ids:
        return {}
    rows = await session.execute(select(User.id, User.display_name).where(User.id.in_(user_ids)))
    return {user_id: name for user_id, name in rows.all()}


@router.get(
    "/questions",
    response_model=Page[SchoolQuestionOut],
    status_code=200,
    operation_id="listSchoolQuestions",
    summary="本校校本库题目列表（合并卡片只算一张）",
)
async def list_school_bank_questions(
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_MODERATE_SCHOOL))],
    session: Annotated[AsyncSession, Depends(get_session)],
    params: Annotated[SchoolQuestionListParams, Query()],
) -> Page[SchoolQuestionOut]:
    page = await list_school_questions(
        session,
        tenant_id=ctx.tenant_id,
        teacher_id=params.teacher_id,
        keyword=(params.q or "").strip() or None,
        subject=params.subject or None,
        stage=params.stage,
        offset=(params.page - 1) * params.page_size,
        limit=params.page_size,
    )
    names = await _display_names(session, {row.creator_id for row in page.rows if row.creator_id})
    tags = await load_question_tags(session, [row.question.id for row in page.rows], tenant_id=ctx.tenant_id)
    return Page[SchoolQuestionOut](
        items=[
            SchoolQuestionOut(
                id=row.question.id,
                document_id=row.question.document_id,
                number=row.question.number,
                type=row.question.type,
                stem_preview=row.question.stem[:STEM_PREVIEW_CHARS],
                creator_id=row.creator_id,
                creator_name=names.get(row.creator_id) if row.creator_id else None,
                shared_at=row.question.updated_at,
                subject=row.subject,
                grade=row.grade,
                tags=tags.get(row.question.id, []),
                source_label=source_label(row.document_name, row.question.number),
            )
            for row in page.rows
        ],
        pagination=Pagination.build(params, total=page.total),
    )


@router.post(
    "/questions/takedown",
    response_model=TakedownOut,
    status_code=200,
    operation_id="takedownSchoolQuestions",
    summary="批量下架校本库题目（改回私人，不删除）",
)
async def takedown_school_bank_questions(
    payload: TakedownIn,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_MODERATE_SCHOOL))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> TakedownOut:
    rows = await takedown_school_questions(session, tenant_id=ctx.tenant_id, ids=payload.question_ids)
    ids = sorted(row.id for row in rows)
    reason = (payload.reason or "").strip() or None
    await audit(
        session,
        ctx,
        tenant_id=ctx.tenant_id,
        action=AuditAction.SCHOOL_QUESTION_TAKEDOWN,
        target_type="question",
        detail={
            "count": len(ids),
            "questionIds": [str(question_id) for question_id in ids],
            "reason": reason,
        },
    )
    return TakedownOut(taken_down=len(ids), question_ids=ids)


@router.get(
    "/questions/{question_id}",
    response_model=SchoolQuestionDetailOut,
    status_code=200,
    operation_id="getSchoolQuestion",
    summary="校本库题目详情（题干、选项、答案、解析、题图）",
)
async def get_school_bank_question(
    question_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_MODERATE_SCHOOL))],
    session: Annotated[AsyncSession, Depends(get_session)],
    store: Annotated[StoragePort, Depends(storage)],
) -> SchoolQuestionDetailOut:
    question = await get_school_question(session, tenant_id=ctx.tenant_id, question_id=question_id)
    if question is None:
        raise NotFoundError()
    base = await build_question_out(session, ctx, question)
    creator_id, subject, grade = await creator_facts(
        session, tenant_id=ctx.tenant_id, question_id=question.id
    )
    names = await _display_names(session, {creator_id} if creator_id else set())
    assets = list(
        (
            await session.execute(
                select(QuestionAsset)
                .where(QuestionAsset.tenant_id == ctx.tenant_id, QuestionAsset.question_id == question.id)
                .order_by(QuestionAsset.position, QuestionAsset.created_at, QuestionAsset.id)
            )
        )
        .scalars()
        .all()
    )
    return SchoolQuestionDetailOut(
        **base.model_dump(),
        creator_id=creator_id,
        creator_name=names.get(creator_id) if creator_id else None,
        shared_at=question.updated_at,
        subject=subject,
        grade=grade,
        assets=await _assets_out(session, ctx, store, assets),
        trace=trace_out(await trace_own_school_question(session, tenant_id=ctx.tenant_id, question=question)),
    )


@router.get(
    "/contributions",
    response_model=ContributionsOut,
    status_code=200,
    operation_id="listSchoolContributions",
    summary="本校教师的校本库贡献统计",
)
async def list_school_contributions(
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_MODERATE_SCHOOL))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> ContributionsOut:
    members = (
        await session.execute(
            select(User.id, User.display_name)
            .join(TenantMember, TenantMember.user_id == User.id)
            .where(
                TenantMember.tenant_id == ctx.tenant_id,
                TenantMember.role.in_([MembershipRole.TEACHER, MembershipRole.SCHOOL_ADMIN]),
            )
            .order_by(User.display_name, User.id)
        )
    ).all()
    stats = {
        row.user_id: row
        for row in await contributions_by_creator(
            session, tenant_id=ctx.tenant_id, user_ids=[user_id for user_id, _ in members]
        )
    }
    return ContributionsOut(
        items=[
            ContributionOut(
                user_id=user_id,
                display_name=name,
                shared_count=stats[user_id].shared_count,
                approved_count=stats[user_id].approved_count,
            )
            for user_id, name in members
        ]
    )
