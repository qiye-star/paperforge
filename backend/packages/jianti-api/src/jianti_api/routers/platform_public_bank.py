"""``/platform/school-questions``、``/platform/public-questions*``：运营端平台公共题库。

阶段 14 D1，决策 E2，R5/R7。

- 待采纳池：跨租户的校本题（``visibility = 'school'``、已入库），标注是否已采纳；
- 采纳：复制到平台租户（``jianti_adapters.bank.public_bank.adopt_question``），**逐题一个事务**，
  一道失败不影响
  其它，结果逐题返回；幂等（已采纳的返回那道公共题）；
- 公共题列表 / 详情 / 内容修正（平台租户内复用 ``PATCH /questions/{id}`` 的同一份更新实现）；
- 下架 / 重新上架（R5：平台租户内 ``private`` ↔ ``public``；已进卷 / 已布置的照常可读）。

**没有删除端点**：公共题被各租户试卷按 ``question_id`` 引用（外键 RESTRICT），只能下架
（docs/rebuild/14 §4.1）。
全部挂 ``require_ops``（业务池令牌 404）。字面量路径 ``/public-questions/adopt`` 声明在
``/public-questions/{question_id}`` 之前。
"""

from __future__ import annotations

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.auth.claims import TokenClaims
from jianti_adapters.auth.sync import get_user_by_casdoor_id
from jianti_adapters.bank.public_bank import (
    AdoptResult,
    adopt_question,
    discard_copied_objects,
    get_public_question,
    list_public_questions,
    list_school_candidates,
    set_public_visibility,
)
from jianti_adapters.bank.tags import get_or_create_tags, normalize_tag_names
from jianti_adapters.bank.trace import trace_public_question, trace_school_question_for_ops
from jianti_adapters.db.enums import QuestionVisibility, TagSource
from jianti_adapters.db.models.bank import Question, QuestionAsset, QuestionTag
from jianti_api.audit import audit
from jianti_api.deps import get_session, require_ops, storage
from jianti_api.pagination import Page, Pagination
from jianti_api.public_bank_schemas import (
    STEM_PREVIEW_CHARS,
    AdoptIn,
    AdoptOut,
    AdoptResultOut,
    PublicQuestionDetailOut,
    PublicQuestionListParams,
    PublicQuestionOut,
    PublicQuestionPatchIn,
    PublicQuestionStatusOut,
    SchoolCandidateDetailOut,
    SchoolCandidateListParams,
    SchoolCandidateOut,
)
from jianti_api.question_schemas import build_question_out, load_question_tags
from jianti_api.routers.questions import QuestionPatchRequest, _apply_question_update, _assets_out
from jianti_api.trace_schemas import trace_out
from jianti_core.errors import JiantiError, NotFoundError
from jianti_core.types import PLATFORM_TENANT_ID, Role, TenantContext
from jianti_domains.audit import AuditAction
from jianti_domains.bank.trace import source_label
from jianti_domains.ports import StoragePort

router = APIRouter(prefix="/platform", tags=["platform"], dependencies=[Depends(require_ops)])

#: 运营在平台租户里操作公共题时用的上下文（复用租户侧的更新 / 签名实现）。``PLATFORM_ADMIN`` 不是教师，
#: 文档对象读授权按「本租户即放行」走（``files_acl._restricted_user``）。
_PLATFORM_CTX = TenantContext(tenant_id=PLATFORM_TENANT_ID, role=Role.PLATFORM_ADMIN, user_id=None)


def _keyword(value: str | None) -> str | None:
    return (value or "").strip() or None


@router.get(
    "/school-questions",
    response_model=Page[SchoolCandidateOut],
    status_code=200,
    operation_id="listPlatformSchoolQuestions",
    summary="跨租户的待采纳校本题（标注是否已采纳）",
)
async def list_platform_school_questions(
    params: Annotated[SchoolCandidateListParams, Query()],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> Page[SchoolCandidateOut]:
    page = await list_school_candidates(
        session,
        tenant_id=params.tenant_id,
        keyword=_keyword(params.q),
        subject=params.subject or None,
        stage=params.stage,
        adopted=params.adopted,
        offset=(params.page - 1) * params.page_size,
        limit=params.page_size,
    )
    return Page[SchoolCandidateOut](
        items=[
            SchoolCandidateOut(
                id=row.question.id,
                tenant_id=row.tenant_id,
                tenant_name=row.tenant_name,
                number=row.question.number,
                type=row.question.type,
                stem_preview=row.question.stem[:STEM_PREVIEW_CHARS],
                answer_status=row.question.answer_status,
                subject=row.subject,
                grade=row.grade,
                shared_at=row.question.updated_at,
                adopted_question_id=row.adopted_question_id,
                source_label=source_label(row.document_name, row.question.number),
            )
            for row in page.rows
        ],
        pagination=Pagination.build(params, total=page.total),
    )


@router.get(
    "/school-questions/{question_id}",
    response_model=SchoolCandidateDetailOut,
    status_code=200,
    operation_id="getPlatformSchoolQuestion",
    summary="待采纳池里一道校本题的详情与溯源链",
)
async def get_platform_school_question(
    question_id: UUID,
    session: Annotated[AsyncSession, Depends(get_session)],
    store: Annotated[StoragePort, Depends(storage)],
) -> SchoolCandidateDetailOut:
    """只认「别校（非平台）、``school``、已入库」的题，其余一律 404（私人题运营看不到）。"""
    page = await list_school_candidates(session, question_ids=[question_id], limit=1)
    if not page.rows:
        raise NotFoundError()
    [row] = page.rows
    question = row.question
    ctx = TenantContext(tenant_id=question.tenant_id, role=Role.PLATFORM_ADMIN, user_id=None)
    base = await build_question_out(session, ctx, question)
    assets = list(
        (
            await session.execute(
                select(QuestionAsset)
                .where(
                    QuestionAsset.tenant_id == question.tenant_id, QuestionAsset.question_id == question.id
                )
                .order_by(QuestionAsset.position, QuestionAsset.created_at, QuestionAsset.id)
            )
        )
        .scalars()
        .all()
    )
    return SchoolCandidateDetailOut(
        **base.model_dump(),
        tenant_id=row.tenant_id,
        tenant_name=row.tenant_name,
        subject=row.subject,
        grade=row.grade,
        adopted_question_id=row.adopted_question_id,
        assets=await _assets_out(session, ctx, store, assets),
        trace=trace_out(await trace_school_question_for_ops(session, question)),
    )


async def _adopt_one(
    session: AsyncSession, store: StoragePort, claims: TokenClaims, source_id: UUID, actor_id: UUID | None
) -> AdoptResultOut:
    result: AdoptResult | None = None
    try:
        result = await adopt_question(session, store, source_question_id=source_id, actor=actor_id)
        if result.created:
            await audit(
                session,
                claims,
                tenant_id=PLATFORM_TENANT_ID,
                action=AuditAction.PUBLIC_QUESTION_ADOPT,
                target_type="question",
                target_id=result.question.id,
                detail={"sourceQuestionId": str(source_id)},
            )
        public_id = result.question.id
        await session.commit()
    except JiantiError as error:
        await session.rollback()
        if result is not None:
            await discard_copied_objects(store, result.copied)
        return AdoptResultOut(
            source_question_id=source_id,
            status="failed",
            public_question_id=None,
            error_code=error.code,
            error_message=error.message,
        )
    except IntegrityError:
        # 并发采纳同一道题撞上 ``uq_questions_adopted_from_id``：输家回滚、清掉自己复制的对象，
        # 按幂等返回赢家。
        await session.rollback()
        if result is not None:
            await discard_copied_objects(store, result.copied)
        winner = (
            await session.execute(
                select(Question.id).where(
                    Question.tenant_id == PLATFORM_TENANT_ID, Question.adopted_from_id == source_id
                )
            )
        ).scalar_one_or_none()
        if winner is None:
            return AdoptResultOut(
                source_question_id=source_id,
                status="failed",
                public_question_id=None,
                error_code="conflict",
                error_message="采纳时发生冲突，请重试",
            )
        return AdoptResultOut(
            source_question_id=source_id, status="already_adopted", public_question_id=winner
        )
    return AdoptResultOut(
        source_question_id=source_id,
        status="adopted" if result.created else "already_adopted",
        public_question_id=public_id,
    )


@router.post(
    "/public-questions/adopt",
    response_model=AdoptOut,
    status_code=200,
    operation_id="adoptPublicQuestions",
    summary="采纳校本题进平台公共题库（逐题独立、幂等）",
)
async def adopt_public_questions(
    payload: AdoptIn,
    claims: Annotated[TokenClaims, Depends(require_ops)],
    session: Annotated[AsyncSession, Depends(get_session)],
    store: Annotated[StoragePort, Depends(storage)],
) -> AdoptOut:
    """逐题一个事务：一道失败只让这一道 ``failed``，其余照常。

    失败码：不存在 / 不是校本题 → ``not_found``；未入库 → ``question_not_in_bank``；
    题图缺失 → ``adopt_asset_missing``。审计 ``public_question.adopt`` 每道新采纳的一条。
    """
    ops_user = await get_user_by_casdoor_id(session, claims.sub)
    actor_id = ops_user.id if ops_user is not None else None
    results = [
        await _adopt_one(session, store, claims, source_id, actor_id)
        for source_id in dict.fromkeys(payload.question_ids)
    ]
    return AdoptOut(
        adopted=sum(item.status == "adopted" for item in results),
        already_adopted=sum(item.status == "already_adopted" for item in results),
        failed=sum(item.status == "failed" for item in results),
        results=results,
    )


@router.get(
    "/public-questions",
    response_model=Page[PublicQuestionOut],
    status_code=200,
    operation_id="listPublicQuestions",
    summary="平台公共题库（在架与已下架，含来源学校与引用数）",
)
async def list_platform_public_questions(
    params: Annotated[PublicQuestionListParams, Query()],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> Page[PublicQuestionOut]:
    page = await list_public_questions(
        session,
        status=params.status,
        keyword=_keyword(params.q),
        subject=params.subject or None,
        stage=params.stage,
        offset=(params.page - 1) * params.page_size,
        limit=params.page_size,
    )
    tags = await load_question_tags(
        session, [row.question.id for row in page.rows], tenant_id=PLATFORM_TENANT_ID
    )
    return Page[PublicQuestionOut](
        items=[
            PublicQuestionOut(
                id=row.question.id,
                document_id=row.question.document_id,
                number=row.question.number,
                type=row.question.type,
                stem_preview=row.question.stem[:STEM_PREVIEW_CHARS],
                subject=row.subject,
                grade=row.grade,
                status=row.status,
                adopted_from_id=row.adopted_from_id,
                adopted_from_tenant_id=row.adopted_from_tenant_id,
                adopted_from_tenant_name=row.adopted_from_tenant_name,
                paper_item_count=row.paper_item_count,
                assignment_item_count=row.assignment_item_count,
                adopted_at=row.adopted_at,
                updated_at=row.question.updated_at,
                tags=tags.get(row.question.id, []),
                source_label=source_label(row.source_document_name, row.source_number),
            )
            for row in page.rows
        ],
        pagination=Pagination.build(params, total=page.total),
    )


async def _detail(session: AsyncSession, store: StoragePort, question: Question) -> PublicQuestionDetailOut:
    [row] = (await list_public_questions(session, question_ids=[question.id], limit=1)).rows
    base = await build_question_out(session, _PLATFORM_CTX, question)
    assets = list(
        (
            await session.execute(
                select(QuestionAsset)
                .where(
                    QuestionAsset.tenant_id == PLATFORM_TENANT_ID, QuestionAsset.question_id == question.id
                )
                .order_by(QuestionAsset.position, QuestionAsset.created_at, QuestionAsset.id)
            )
        )
        .scalars()
        .all()
    )
    return PublicQuestionDetailOut(
        **base.model_dump(),
        public_status=row.status,
        adopted_from_id=row.adopted_from_id,
        adopted_from_tenant_id=row.adopted_from_tenant_id,
        adopted_from_tenant_name=row.adopted_from_tenant_name,
        paper_item_count=row.paper_item_count,
        assignment_item_count=row.assignment_item_count,
        subject=row.subject,
        grade=row.grade,
        assets=await _assets_out(session, _PLATFORM_CTX, store, assets),
        trace=trace_out(await trace_public_question(session, question)),
    )


async def _require_public_question(session: AsyncSession, question_id: UUID) -> Question:
    question = await get_public_question(session, question_id)
    if question is None:
        raise NotFoundError()
    return question


@router.get(
    "/public-questions/{question_id}",
    response_model=PublicQuestionDetailOut,
    status_code=200,
    operation_id="getPublicQuestion",
    summary="公共题详情（题干、选项、答案、解析、题图、来源学校、引用数）",
)
async def get_platform_public_question(
    question_id: UUID,
    session: Annotated[AsyncSession, Depends(get_session)],
    store: Annotated[StoragePort, Depends(storage)],
) -> PublicQuestionDetailOut:
    return await _detail(session, store, await _require_public_question(session, question_id))


@router.patch(
    "/public-questions/{question_id}",
    response_model=PublicQuestionDetailOut,
    status_code=200,
    operation_id="updatePublicQuestion",
    summary="修正公共题内容（题干 / 选项 / 答案 / 解析 / 题型 / 分值 / 标签）",
)
async def update_platform_public_question(
    question_id: UUID,
    payload: PublicQuestionPatchIn,
    claims: Annotated[TokenClaims, Depends(require_ops)],
    session: Annotated[AsyncSession, Depends(get_session)],
    store: Annotated[StoragePort, Depends(storage)],
) -> PublicQuestionDetailOut:
    """内容字段交给租户侧 ``PATCH /questions/{id}`` 的同一份实现
    （``_apply_question_update``，平台租户上下文）；
    标签按名整集替换（平台租户的 ``tags`` 行 get-or-create）。引用它的试卷打印时读到的就是修正后的内容
    （引用而非复制）；已布置作业用的是布置时的快照，不受影响。

    写一条 ``public_question.update`` 审计（终审 M10，与采纳 / 下架 / 上架同口径），``detail.fields``
    只记改了哪些字段名，不记内容。"""
    question = await _require_public_question(session, question_id)
    fields = payload.model_dump(exclude_unset=True, exclude={"tags"})
    if fields:
        await _apply_question_update(
            session, _PLATFORM_CTX, question, QuestionPatchRequest.model_validate(fields)
        )
    if payload.tags is not None:
        names = normalize_tag_names(payload.tags)
        await session.execute(
            delete(QuestionTag).where(
                QuestionTag.tenant_id == PLATFORM_TENANT_ID, QuestionTag.question_id == question.id
            )
        )
        for tag in await get_or_create_tags(session, tenant_id=PLATFORM_TENANT_ID, names=names):
            session.add(
                QuestionTag(
                    tenant_id=PLATFORM_TENANT_ID,
                    question_id=question.id,
                    tag_id=tag.id,
                    source=TagSource.MANUAL,
                )
            )
        await session.flush()
    changed_fields = sorted(payload.model_dump(exclude_unset=True, by_alias=True))
    if changed_fields:
        await audit(
            session,
            claims,
            tenant_id=PLATFORM_TENANT_ID,
            action=AuditAction.PUBLIC_QUESTION_UPDATE,
            target_type="question",
            target_id=question.id,
            detail={"fields": changed_fields},
        )
    return await _detail(session, store, question)


async def _change_status(
    session: AsyncSession, claims: TokenClaims, question_id: UUID, *, taking_down: bool
) -> PublicQuestionStatusOut:
    question, changed = await set_public_visibility(
        session,
        question_id=question_id,
        visibility=QuestionVisibility.PRIVATE if taking_down else QuestionVisibility.PUBLIC,
    )
    if changed:
        await audit(
            session,
            claims,
            tenant_id=PLATFORM_TENANT_ID,
            action=AuditAction.PUBLIC_QUESTION_TAKEDOWN
            if taking_down
            else AuditAction.PUBLIC_QUESTION_REPUBLISH,
            target_type="question",
            target_id=question.id,
        )
    return PublicQuestionStatusOut(
        id=question.id, status="taken_down" if taking_down else "public", changed=changed
    )


@router.post(
    "/public-questions/{question_id}/takedown",
    response_model=PublicQuestionStatusOut,
    status_code=200,
    operation_id="takedownPublicQuestion",
    summary="下架公共题（新组卷不可再选，已进卷 / 已布置的照常可用）",
)
async def takedown_platform_public_question(
    question_id: UUID,
    claims: Annotated[TokenClaims, Depends(require_ops)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> PublicQuestionStatusOut:
    return await _change_status(session, claims, question_id, taking_down=True)


@router.post(
    "/public-questions/{question_id}/republish",
    response_model=PublicQuestionStatusOut,
    status_code=200,
    operation_id="republishPublicQuestion",
    summary="重新上架已下架的公共题",
)
async def republish_platform_public_question(
    question_id: UUID,
    claims: Annotated[TokenClaims, Depends(require_ops)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> PublicQuestionStatusOut:
    return await _change_status(session, claims, question_id, taking_down=False)
