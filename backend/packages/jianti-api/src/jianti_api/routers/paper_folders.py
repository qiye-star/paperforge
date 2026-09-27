"""``/paper-folders``：卷库文件夹的创建、改名/移动、删除（docs/plan/12 Task 3）。

规则（8 层深度、名称 trim + 空白折叠、环检测）在顶层 ``jianti_domains.folder_tree``——与题库
文件夹（``jianti_api.routers.question_folders``）共用同一套，这里传 ``scope_label="卷库"``
换超限提示文案。数据库读写在 ``jianti_adapters.papers.folder_repository.FolderRepository``；
响应/请求模型在 ``jianti_api.paper_folder_schemas``（独立模块，避开与 Task 2 重写中的
``routers.papers.PaperFolderOut`` 撞名，见该模块的说明）。

``PATCH`` 用 ``payload.model_fields_set`` 区分「``parentId`` 没传」（不动）与「显式 ``null``」
（移到根），与 ``question_folders.py`` 同一套写法。
"""

from __future__ import annotations

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models.papers import PaperFolder
from jianti_adapters.papers.folder_repository import FolderRepository
from jianti_api.deps import get_session, require
from jianti_api.paper_folder_schemas import PaperFolderCreateIn, PaperFolderOut, PaperFolderUpdateIn
from jianti_core.errors import FolderNotEmptyError, NotFoundError
from jianti_core.types import TenantContext
from jianti_domains.folder_tree import check_create, check_move, normalize_folder_name
from jianti_domains.identity.policy import Action

router = APIRouter(prefix="/paper-folders", tags=["paper-folders"])

_SCOPE_LABEL = "卷库"


async def _get_or_404(repo: FolderRepository, folder_id: UUID) -> PaperFolder:
    folder = await repo.get(folder_id)
    if folder is None:
        raise NotFoundError()
    return folder


async def _to_out(session: AsyncSession, ctx: TenantContext, folder: PaperFolder) -> PaperFolderOut:
    count = await FolderRepository(session, ctx.tenant_id).paper_count(folder.id)
    return PaperFolderOut(id=folder.id, parent_id=folder.parent_id, name=folder.name, paper_count=count)


@router.post(
    "",
    response_model=PaperFolderOut,
    status_code=201,
    operation_id="createPaperFolder",
    summary="新建卷库文件夹",
)
async def create_paper_folder(
    payload: PaperFolderCreateIn,
    ctx: Annotated[TenantContext, Depends(require(Action.PAPER_CREATE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> PaperFolderOut:
    """顺序：名称规范化（纯计算）→ 并发锁 → 深度/父存在校验 → 同级重名校验 → 落库。

    任何一步失败都不写任何行——与 ``question_folders.create_question_folder`` 同一套顺序。
    """
    name = normalize_folder_name(payload.name)
    repo = FolderRepository(session, ctx.tenant_id)
    await repo.lock_for_write(payload.parent_id)
    parents = await repo.load_parents()
    check_create(payload.parent_id, parents, scope_label=_SCOPE_LABEL)
    await repo.ensure_name_available(parent_id=payload.parent_id, name=name)

    folder = PaperFolder(tenant_id=ctx.tenant_id, parent_id=payload.parent_id, name=name)
    session.add(folder)
    await session.flush()
    return await _to_out(session, ctx, folder)


@router.patch(
    "/{folder_id}",
    response_model=PaperFolderOut,
    operation_id="updatePaperFolder",
    summary="改名 / 移动卷库文件夹",
)
async def update_paper_folder(
    folder_id: UUID,
    payload: PaperFolderUpdateIn,
    ctx: Annotated[TenantContext, Depends(require(Action.PAPER_CREATE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> PaperFolderOut:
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
        check_move(folder_id, new_parent_id, parents, scope_label=_SCOPE_LABEL)

    await repo.ensure_name_available(parent_id=new_parent_id, name=new_name, exclude_id=folder_id)

    folder.name = new_name
    folder.parent_id = new_parent_id
    await session.flush()
    return await _to_out(session, ctx, folder)


@router.delete(
    "/{folder_id}",
    status_code=204,
    operation_id="deletePaperFolder",
    summary="删除卷库文件夹（须为空：无子文件夹、无试卷）",
)
async def delete_paper_folder(
    folder_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.PAPER_CREATE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> None:
    repo = FolderRepository(session, ctx.tenant_id)
    folder = await _get_or_404(repo, folder_id)
    if await repo.has_children_or_papers(folder_id):
        raise FolderNotEmptyError()
    await session.delete(folder)
    await session.flush()
