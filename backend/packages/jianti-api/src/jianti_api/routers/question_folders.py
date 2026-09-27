"""``/question-folders``：题库文件夹的创建、改名/移动、删除（docs/rebuild/11 Task 6）。

规则（8 层深度、名称 trim + 空白折叠、环检测）在 ``jianti_domains.bank.folders``；数据库读写
在 ``jianti_adapters.bank.folder_repository.FolderRepository``。响应模型复用
``jianti_api.routers.bank.QuestionFolderOut``——那个模型已经在 ``/bank/overview`` 的契约里，
这里不重新定义同名模型（撞名会被 OpenAPI 改写成前缀长名，`BankOverviewOut.folders` 与这三个
端点的响应就会变成两个不同的 TS 类型，尽管字段完全一样）。

``PATCH`` 用 ``payload.model_fields_set`` 区分「``parentId`` 没传」（不动）与「显式 ``null``」
（移到根）——``QuestionFolderUpdateRequest.parent_id`` 的默认值本身就是 ``None``，不看
``model_fields_set`` 就分不清这两种请求体。
"""

from __future__ import annotations

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends
from pydantic import ConfigDict
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.bank.folder_repository import FolderRepository
from jianti_adapters.db.models.bank import QuestionFolder
from jianti_api.deps import get_session, require
from jianti_api.routers.bank import QuestionFolderOut
from jianti_api.schemas import CamelModel
from jianti_core.errors import FolderNotEmptyError, NotFoundError
from jianti_core.types import TenantContext
from jianti_domains.bank.folders import check_create, check_move, normalize_folder_name
from jianti_domains.identity.policy import Action

router = APIRouter(prefix="/question-folders", tags=["question-folders"])


class QuestionFolderCreateRequest(CamelModel):
    model_config = ConfigDict(extra="forbid")
    name: str
    parent_id: UUID | None = None


class QuestionFolderUpdateRequest(CamelModel):
    """``name``/``parent_id`` 都可选——只传其中一个就只改那一项。区分「``parentId`` 缺省」与

    「显式 ``null``」靠端点里读 ``model_fields_set``，不能只看这个字段的值（两种情况这里都是
    ``None``）。
    """

    model_config = ConfigDict(extra="forbid")
    name: str | None = None
    parent_id: UUID | None = None


async def _get_or_404(repo: FolderRepository, folder_id: UUID) -> QuestionFolder:
    folder = await repo.get(folder_id)
    if folder is None:
        raise NotFoundError()
    return folder


async def _to_out(session: AsyncSession, ctx: TenantContext, folder: QuestionFolder) -> QuestionFolderOut:
    count = await FolderRepository(session, ctx.tenant_id).question_count(folder.id)
    return QuestionFolderOut(id=folder.id, parent_id=folder.parent_id, name=folder.name, question_count=count)


@router.post(
    "",
    response_model=QuestionFolderOut,
    status_code=201,
    operation_id="createQuestionFolder",
    summary="新建题库文件夹",
)
async def create_question_folder(
    payload: QuestionFolderCreateRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> QuestionFolderOut:
    """顺序：名称规范化（纯计算）→ 并发锁（见 ``FolderRepository.lock_for_write``）→ 深度/父存在

    校验 → 同级重名校验 → 落库。任何一步失败都不写任何行。
    """
    name = normalize_folder_name(payload.name)
    repo = FolderRepository(session, ctx.tenant_id)
    await repo.lock_for_write(payload.parent_id)
    parents = await repo.load_parents()
    check_create(payload.parent_id, parents)
    await repo.ensure_name_available(parent_id=payload.parent_id, name=name)

    folder = QuestionFolder(tenant_id=ctx.tenant_id, parent_id=payload.parent_id, name=name)
    session.add(folder)
    await session.flush()
    return await _to_out(session, ctx, folder)


@router.patch(
    "/{folder_id}",
    response_model=QuestionFolderOut,
    operation_id="updateQuestionFolder",
    summary="改名 / 移动题库文件夹",
)
async def update_question_folder(
    folder_id: UUID,
    payload: QuestionFolderUpdateRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> QuestionFolderOut:
    """``parentId`` 是否在请求体里出现（``model_fields_set``）决定要不要移动；出现且值与当前

    不同才真的跑 ``check_move``（未变化时是纯改名，或整个请求都是幂等的原样重放）。并发锁
    （``lock_for_write``）无论是否真的移动都先取一遍——两个并发请求把**同一位置**的两个不同
    文件夹改成同一个名字，是重名校验本身要防的竞态，与「是否移动」无关。
    """
    repo = FolderRepository(session, ctx.tenant_id)
    folder = await _get_or_404(repo, folder_id)

    new_name = folder.name
    if "name" in payload.model_fields_set and payload.name is not None:
        new_name = normalize_folder_name(payload.name)

    moving = "parent_id" in payload.model_fields_set
    new_parent_id = payload.parent_id if moving else folder.parent_id
    parent_changed = moving and new_parent_id != folder.parent_id

    await repo.lock_for_write(new_parent_id)
    if parent_changed:
        parents = await repo.load_parents()
        check_move(folder_id, new_parent_id, parents)

    await repo.ensure_name_available(parent_id=new_parent_id, name=new_name, exclude_id=folder_id)

    folder.name = new_name
    folder.parent_id = new_parent_id
    await session.flush()
    return await _to_out(session, ctx, folder)


@router.delete(
    "/{folder_id}",
    status_code=204,
    operation_id="deleteQuestionFolder",
    summary="删除题库文件夹（须为空：无子文件夹、无任何状态的题）",
)
async def delete_question_folder(
    folder_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> None:
    """``questions.folder_id`` 是 ``ON DELETE SET NULL``——数据库不会替我们拦「文件夹只挂着题」

    的情形，必须应用层显式查一次（``has_children_or_questions``，任何状态的题都算，不止卡片）。
    """
    repo = FolderRepository(session, ctx.tenant_id)
    folder = await _get_or_404(repo, folder_id)
    if await repo.has_children_or_questions(folder_id):
        raise FolderNotEmptyError()
    await session.delete(folder)
    await session.flush()
