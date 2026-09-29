"""``/comment-templates``：评语模板（13 追加需求）——教师批改时一键插入的常用评语。

门禁 ``Action.SUBMISSION_GRADE``：只有教师能用，学校管理员 / 学生一律 404。每位教师只能看 / 改 / 删自己的，
别人的（同校其他教师、别的租户）一律 404。列表先列本人的（按 ``position``、``created_at``），后列内置预设
（``builtin = true``、``id = null``；本人已有同文字的预设不重复列）。

规则在 ``jianti_domains.teaching.comment_templates``，
读写在 ``jianti_adapters.teaching.comment_templates_repository``。
"""

from __future__ import annotations

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models.teaching import CommentTemplate
from jianti_adapters.teaching.comment_templates_repository import CommentTemplateRepository
from jianti_api.deps import get_session, require
from jianti_api.teaching_schemas import (
    CommentTemplateCreateIn,
    CommentTemplateListOut,
    CommentTemplateOut,
    CommentTemplateUpdateIn,
)
from jianti_core.errors import NotFoundError
from jianti_core.types import TenantContext
from jianti_domains.enums import CommentTemplateKind
from jianti_domains.identity.policy import Action
from jianti_domains.teaching.comment_templates import builtin_texts_to_show

router = APIRouter(prefix="/comment-templates", tags=["grading"])

GraderCtx = Annotated[TenantContext, Depends(require(Action.SUBMISSION_GRADE))]
Session = Annotated[AsyncSession, Depends(get_session)]


def _repo(session: AsyncSession, ctx: TenantContext) -> CommentTemplateRepository:
    # API 请求的 ``user_id`` 恒为真值（见 ``TenantContext``）；万一为空，按「没有自己的模板」处理成 404。
    if ctx.user_id is None:
        raise NotFoundError()
    return CommentTemplateRepository(session, ctx.tenant_id, ctx.user_id)


def _own_out(row: CommentTemplate) -> CommentTemplateOut:
    return CommentTemplateOut(id=row.id, kind=row.kind, text=row.text, builtin=False)


@router.get(
    "",
    response_model=CommentTemplateListOut,
    status_code=200,
    operation_id="listCommentTemplates",
    summary="评语模板列表：先本人的，后内置预设（与本人同文字的预设不重复列）",
)
async def list_comment_templates(
    ctx: GraderCtx, session: Session, kind: Annotated[CommentTemplateKind, Query()]
) -> CommentTemplateListOut:
    rows = await _repo(session, ctx).list(kind)
    builtins = builtin_texts_to_show(kind, (row.text for row in rows))
    return CommentTemplateListOut(
        items=[_own_out(row) for row in rows]
        + [CommentTemplateOut(id=None, kind=kind, text=text, builtin=True) for text in builtins]
    )


@router.post(
    "",
    response_model=CommentTemplateOut,
    status_code=201,
    operation_id="createCommentTemplate",
    summary="新建一条评语模板（排在本人同类模板末尾）",
)
async def create_comment_template(
    payload: CommentTemplateCreateIn, ctx: GraderCtx, session: Session
) -> CommentTemplateOut:
    row = await _repo(session, ctx).create(payload.kind, payload.text)
    return _own_out(row)


@router.patch(
    "/{template_id}",
    response_model=CommentTemplateOut,
    status_code=200,
    operation_id="updateCommentTemplate",
    summary="修改本人一条评语模板的文字",
)
async def update_comment_template(
    template_id: UUID, payload: CommentTemplateUpdateIn, ctx: GraderCtx, session: Session
) -> CommentTemplateOut:
    row = await _repo(session, ctx).update_text(template_id, payload.text)
    return _own_out(row)


@router.delete(
    "/{template_id}",
    status_code=204,
    operation_id="deleteCommentTemplate",
    summary="删除本人一条评语模板",
)
async def delete_comment_template(template_id: UUID, ctx: GraderCtx, session: Session) -> None:
    await _repo(session, ctx).delete(template_id)
