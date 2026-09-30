"""``POST /questions/visibility``：教师把自己的题共享到校本库 / 改回私人（阶段 14 C3）。

只能动自己（有效创建者）的题；不存在 / 别人的 / 别校的一律整批 404；共享要求已入库（422
``question_not_in_bank``）。合并组按整组展开但只动调用方自己创建的成员，见
``jianti_adapters.bank.school_bank``。
字面量路径，必须先于 ``questions.router`` 的 ``/{question_id}`` 注册（见 ``routers/__init__.py``）。
"""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.bank.question_groups import load_provenance
from jianti_adapters.bank.school_bank import set_own_visibility
from jianti_adapters.db.enums import QuestionVisibility
from jianti_api.audit import audit
from jianti_api.deps import get_session, require
from jianti_api.question_schemas import _question_out, load_question_tags
from jianti_api.school_bank_schemas import SetVisibilityIn, SetVisibilityOut
from jianti_core.errors import NotFoundError
from jianti_core.types import TenantContext
from jianti_domains.audit import AuditAction
from jianti_domains.identity.policy import Action

router = APIRouter(prefix="/questions", tags=["questions"])


@router.post(
    "/visibility",
    response_model=SetVisibilityOut,
    status_code=200,
    operation_id="setQuestionsVisibility",
    summary="批量共享到校本库 / 改回私人（只能动自己创建的题）",
)
async def set_questions_visibility(
    payload: SetVisibilityIn,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_SHARE_SCHOOL))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> SetVisibilityOut:
    if ctx.user_id is None:
        raise NotFoundError()
    change = await set_own_visibility(
        session,
        tenant_id=ctx.tenant_id,
        user_id=ctx.user_id,
        ids=payload.question_ids,
        visibility=QuestionVisibility(payload.visibility),
    )
    # 每道真正改了可见性的题一条审计（target_id = 题目 id），detail 只记本批数量；溯源链的共享时间由此得出。
    action = AuditAction.QUESTION_SHARE if payload.visibility == "school" else AuditAction.QUESTION_UNSHARE
    for question_id in sorted(change.changed_ids):
        await audit(
            session,
            ctx,
            tenant_id=ctx.tenant_id,
            action=action,
            target_type="question",
            target_id=question_id,
            detail={"count": change.updated},
        )
    rows = change.questions
    tags = await load_question_tags(session, [row.id for row in rows], tenant_id=ctx.tenant_id)
    provenance = await load_provenance(session, tenant_id=ctx.tenant_id, questions=rows)
    return SetVisibilityOut(
        updated=change.updated,
        items=[_question_out(row, tags.get(row.id, []), provenance.get(row.id)) for row in rows],
    )
