"""``/paper-library``、``/papers``：试卷库、试卷读写与复制（docs/plan/12 Task 2），打印数据（Task 6）。

路由声明顺序（字面量路径在参数路径之前）：``GET /paper-library`` →（Task 5 的 ``POST /papers/smart-fill``）→
``POST /papers`` → ``GET/PUT/PATCH/DELETE /papers/{paper_id}`` → ``POST /papers/{paper_id}/copy`` →
``GET /papers/{paper_id}/print-data``。

写端点（``createPaper``/``savePaper``）的流程：Pydantic 字段校验 → ``load_paper(for_update=True)``（仅保存）→
``check_question_availability``（R8：新增条目必须是题库卡片，``keep`` = 本卷已保存的题）顺带取回每道题的材料 →
领域 ``check_items``（再查一遍数量 / 去重 / 板块 / 分值，加上材料连续且同板块，R7）→ 写试卷行
（``settings_to_stored``）→ ``write_items`` 整表替换 → ``build_paper_out``。

规则在 ``jianti_domains.papers``，数据库读写在 ``jianti_adapters.papers.repository``，模型与组装在
``jianti_api.paper_schemas``。可见范围 = 租户（R9），权限一律 ``PAPER_CREATE``，打印数据 ``PAPER_PRINT``。
"""

from __future__ import annotations

from dataclasses import replace
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models.papers import Paper
from jianti_adapters.papers.preset_repository import SqlPresetRepository
from jianti_adapters.papers.repository import (
    check_question_availability,
    copy_paper,
    delete_paper,
    get_folder,
    load_library,
    load_paper,
    paper_settings,
    summarize,
    write_items,
)
from jianti_api.deps import get_session, require, storage
from jianti_api.paper_schemas import (
    PaperCreateIn,
    PaperLibraryOut,
    PaperMetaIn,
    PaperOut,
    PaperPrintDataOut,
    PaperSummaryOut,
    PaperWriteIn,
    SmartFillIn,
    SmartFillOut,
    build_paper_out,
    build_print_data,
    build_smart_fill_out,
    folder_out,
    settings_from_io,
    summary_out,
)
from jianti_core.errors import ValidationError
from jianti_core.time import now
from jianti_core.types import TenantContext
from jianti_domains.identity.policy import Action
from jianti_domains.papers.items import ItemSpec, check_items
from jianti_domains.papers.print_view import PrintVariant
from jianti_domains.papers.settings import PaperSettings, settings_to_stored
from jianti_domains.ports import StoragePort

router = APIRouter(tags=["papers"])


@router.get(
    "/paper-library",
    response_model=PaperLibraryOut,
    operation_id="getPaperLibrary",
    summary="试卷库：文件夹树（直属试卷数）+ 全部试卷摘要（按更新时间降序）",
)
async def get_paper_library(
    ctx: Annotated[TenantContext, Depends(require(Action.PAPER_CREATE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> PaperLibraryOut:
    folders, papers = await load_library(session, tenant_id=ctx.tenant_id)
    return PaperLibraryOut(
        folders=[folder_out(folder, count) for folder, count in folders],
        papers=[summary_out(summary) for summary in papers],
    )


@router.post(
    "/papers/smart-fill",
    response_model=SmartFillOut,
    status_code=200,
    operation_id="smartFillPaper",
    summary="智能补齐到目标分值（无状态：收当前草稿，返回建议补进的题与差额）",
)
async def smart_fill_paper(
    payload: SmartFillIn,
    ctx: Annotated[TenantContext, Depends(require(Action.PAPER_CREATE))],
    session: Annotated[AsyncSession, Depends(get_session)],
    store: Annotated[StoragePort, Depends(storage)],
) -> SmartFillOut:
    """候选池 = 题库卡片、学科严格等于、年级非空且属于试卷学段、不带材料、排除已选题及其合并组成员
    （R16）。分配：先给没有题的板块，再按板块顺序轮转，每轮每板块补一道接受题型的题，分值按 R4，
    超过剩余差额的跳过；一整轮都补不进就停，``shortfall`` 报剩余差额。
    """
    return await build_smart_fill_out(
        session, store, tenant_id=ctx.tenant_id, user_id=ctx.user_id, payload=payload
    )


async def _validated_write(
    session: AsyncSession,
    ctx: TenantContext,
    payload: PaperWriteIn,
    *,
    keep: frozenset[UUID],
    existing: PaperSettings | None = None,
) -> tuple[list[ItemSpec], dict[str, object]]:
    """可用性（R8）+ 领域条目规则 + 预设版本；返回 ``(item_specs, stored_settings)``。

    预设版本（阶段 14 D3）：入参给了就必须可用（v1 恒可用，其余须是已发布/已停用的版本，否则
    422 ``preset_version_unavailable``）；没给：保存且 ``presetKey`` 没变 = 沿用本卷已记录的版本，
    其余（新建、换了预设）= 该键此刻最大的已发布版本。
    """
    specs = payload.item_specs()
    material_of = await check_question_availability(
        session,
        tenant_id=ctx.tenant_id,
        user_id=ctx.user_id,
        question_ids=[spec.question_id for spec in specs],
        keep=keep,
    )
    settings = settings_from_io(payload.settings)
    settings = replace(settings, preset_version=await _resolve_preset_version(session, payload, existing))
    check_items(specs, section_ids=[section.id for section in settings.sections], material_of=material_of)
    return specs, settings_to_stored(settings)


async def _resolve_preset_version(
    session: AsyncSession, payload: PaperWriteIn, existing: PaperSettings | None
) -> int:
    presets = SqlPresetRepository(session)
    key = payload.settings.preset_key.value
    requested = payload.settings.preset_version
    if requested is None:
        if existing is not None and existing.preset_key == payload.settings.preset_key:
            return existing.preset_version
        return await presets.latest_published_version(key)
    if existing is not None and existing.preset_key == payload.settings.preset_key:
        if requested == existing.preset_version:
            return requested
    if not await presets.version_usable(key, requested):
        raise ValidationError("该预设版本不可用", reason="preset_version_unavailable")
    return requested


@router.post(
    "/papers",
    response_model=PaperOut,
    status_code=201,
    operation_id="createPaper",
    summary="新建试卷（保存到卷库）",
)
async def create_paper(
    payload: PaperCreateIn,
    ctx: Annotated[TenantContext, Depends(require(Action.PAPER_CREATE))],
    session: Annotated[AsyncSession, Depends(get_session)],
    store: Annotated[StoragePort, Depends(storage)],
) -> PaperOut:
    """条目必须都是题库卡片（否则 422 ``paper_question_unavailable``，``extra.questionIds``）；
    同一材料的小题须相邻且同板块（否则 422 ``validation_failed``，
    ``extra.reason = material_not_contiguous``）；``folderId`` 必须是
    本租户的试卷文件夹（否则 404）。
    """
    if payload.folder_id is not None:
        await get_folder(session, tenant_id=ctx.tenant_id, folder_id=payload.folder_id)
    specs, stored = await _validated_write(session, ctx, payload, keep=frozenset())
    paper = Paper(
        tenant_id=ctx.tenant_id,
        title=payload.title,
        subtitle=payload.subtitle,
        settings=stored,
        folder_id=payload.folder_id,
        created_by=ctx.user_id,
    )
    session.add(paper)
    await session.flush()
    await write_items(session, tenant_id=ctx.tenant_id, paper_id=paper.id, items=specs)
    record = await load_paper(session, tenant_id=ctx.tenant_id, paper_id=paper.id)
    return await build_paper_out(session, store, tenant_id=ctx.tenant_id, user_id=ctx.user_id, record=record)


@router.get(
    "/papers/{paper_id}",
    response_model=PaperOut,
    operation_id="getPaper",
    summary="打开试卷：设置 + 条目（题卡、分值、板块、是否仍在题库）",
)
async def get_paper(
    paper_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.PAPER_CREATE))],
    session: Annotated[AsyncSession, Depends(get_session)],
    store: Annotated[StoragePort, Depends(storage)],
) -> PaperOut:
    """设置不合 v1（旧数据）时回落课堂测试的默认设置，不在板块里的条目归入第一个板块（R2）。"""
    record = await load_paper(session, tenant_id=ctx.tenant_id, paper_id=paper_id)
    return await build_paper_out(session, store, tenant_id=ctx.tenant_id, user_id=ctx.user_id, record=record)


@router.put(
    "/papers/{paper_id}",
    response_model=PaperOut,
    operation_id="savePaper",
    summary="保存试卷（整体替换标题、设置与全部条目）",
)
async def save_paper(
    paper_id: UUID,
    payload: PaperWriteIn,
    ctx: Annotated[TenantContext, Depends(require(Action.PAPER_CREATE))],
    session: Annotated[AsyncSession, Depends(get_session)],
    store: Annotated[StoragePort, Depends(storage)],
) -> PaperOut:
    """本卷已保存的条目即使后来离开题库（改回待复核、换了主版本）也可原样保留；新加的条目必须是卡片（R8）。
    同一份卷两处同时保存 = 后写覆盖（不做乐观锁，R20）。
    """
    record = await load_paper(session, tenant_id=ctx.tenant_id, paper_id=paper_id, for_update=True)
    keep = frozenset(item.question_id for item in record.items)
    specs, stored = await _validated_write(
        session, ctx, payload, keep=keep, existing=paper_settings(record.paper)
    )
    paper = record.paper
    paper.title = payload.title
    paper.subtitle = payload.subtitle
    paper.settings = stored
    # 只改了条目时试卷行本身可能没有变化，``onupdate`` 不会触发——显式写更新时间。
    paper.updated_at = now()
    await session.flush()
    await write_items(session, tenant_id=ctx.tenant_id, paper_id=paper.id, items=specs)
    record = await load_paper(session, tenant_id=ctx.tenant_id, paper_id=paper.id)
    return await build_paper_out(session, store, tenant_id=ctx.tenant_id, user_id=ctx.user_id, record=record)


@router.patch(
    "/papers/{paper_id}",
    response_model=PaperSummaryOut,
    operation_id="updatePaperMeta",
    summary="改名 / 移动试卷（folderId 显式 null = 移到根目录）",
)
async def update_paper_meta(
    paper_id: UUID,
    payload: PaperMetaIn,
    ctx: Annotated[TenantContext, Depends(require(Action.PAPER_CREATE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> PaperSummaryOut:
    """``title``/``folderId`` 缺省 = 不动；``folderId`` 显式 ``null`` = 移到根——两种请求体里
    ``folder_id`` 都是 ``None``，靠 ``model_fields_set`` 区分（照 ``question_folders.py`` 的 PATCH）。
    目标文件夹必须是本租户的（否则 404）。
    """
    record = await load_paper(session, tenant_id=ctx.tenant_id, paper_id=paper_id)
    paper = record.paper
    if "title" in payload.model_fields_set and payload.title is not None:
        paper.title = payload.title
    if "folder_id" in payload.model_fields_set:
        if payload.folder_id is not None:
            await get_folder(session, tenant_id=ctx.tenant_id, folder_id=payload.folder_id)
        paper.folder_id = payload.folder_id
    await session.flush()
    return summary_out(await summarize(session, tenant_id=ctx.tenant_id, paper=paper))


@router.delete(
    "/papers/{paper_id}",
    status_code=204,
    operation_id="deletePaper",
    summary="删除试卷（已布置为作业的不能删）",
)
async def delete_paper_endpoint(
    paper_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.PAPER_CREATE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> None:
    """被作业引用 → 409 ``paper_assigned``（R10）。条目随试卷级联删除，题目不受影响。"""
    await delete_paper(session, tenant_id=ctx.tenant_id, paper_id=paper_id)


@router.post(
    "/papers/{paper_id}/copy",
    response_model=PaperSummaryOut,
    status_code=201,
    operation_id="copyPaper",
    summary="复制一份试卷（标题加「（副本）」，同文件夹）",
)
async def copy_paper_endpoint(
    paper_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.PAPER_CREATE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> PaperSummaryOut:
    """设置与条目原样复制（R23）。标题超过 120 字时先截原标题。条目里有此刻对调用方不可见的题
    （已下架的公共题、已取消共享的同校题）→ 422 ``paper_question_unavailable``（终审 M2，R5：新卷里的题
    都是新加入）。"""
    paper = await copy_paper(session, tenant_id=ctx.tenant_id, user_id=ctx.user_id, paper_id=paper_id)
    return summary_out(await summarize(session, tenant_id=ctx.tenant_id, paper=paper))


@router.get(
    "/papers/{paper_id}/print-data",
    response_model=PaperPrintDataOut,
    operation_id="getPaperPrintData",
    summary="打印数据：按学生卷 / 解析卷裁剪（R12），题图为 600 秒预签名 URL 并带宽高",
)
async def get_paper_print_data(
    paper_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.PAPER_PRINT))],
    session: Annotated[AsyncSession, Depends(get_session)],
    store: Annotated[StoragePort, Depends(storage)],
    variant: PrintVariant = PrintVariant.STUDENT,
) -> PaperPrintDataOut:
    """``student``（默认）：每题 ``answer``/``analysis`` 为 ``null``、去掉 ``role = answer`` 的题图；
    材料给正文 + 材料图。``answers``：全部题图；材料 ``content`` 为 ``null``、不给材料图（D2）。
    打印不过滤题库状态——卷里存的题原样打印，哪怕后来改回待复核。不存在 / 跨租户 → 404。
    """
    return await build_print_data(session, store, tenant_id=ctx.tenant_id, paper_id=paper_id, variant=variant)
