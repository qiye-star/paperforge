"""``/school/tag-catalog``：校管在平台标签之外扩充本校标签（阶段 14 D2）。

闸门 ``require(TAG_CATALOG_MANAGE)``（校管 ●、教师 ○ → 404）。写操作永远只碰 ``ctx.tenant_id`` 的行；
``GET`` 返回合并视图——平台行标 ``readOnly``。本校标签不能与同学科学段的平台标签重名
（409 ``tag_name_taken``，含已停用的平台标签）。上级只能选本校自己的标签。
"""

from __future__ import annotations

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Response
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.admin import tag_catalog as service
from jianti_api.audit import audit
from jianti_api.deps import get_session, require
from jianti_api.tag_catalog_schemas import (
    TagCatalogCreateIn,
    TagCatalogItemOut,
    TagCatalogListOut,
    TagCatalogListParams,
    TagCatalogPatchIn,
    entry_out,
)
from jianti_core.types import PLATFORM_TENANT_ID, TenantContext
from jianti_domains.audit import AuditAction
from jianti_domains.identity.policy import Action

router = APIRouter(prefix="/school", tags=["school"])

_Ctx = Annotated[TenantContext, Depends(require(Action.TAG_CATALOG_MANAGE))]


def _out(entry: service.CatalogEntry) -> TagCatalogItemOut:
    is_platform = entry.row.tenant_id == PLATFORM_TENANT_ID
    return entry_out(entry, read_only=is_platform, scope="platform" if is_platform else "school")


@router.get(
    "/tag-catalog",
    response_model=TagCatalogListOut,
    status_code=200,
    operation_id="listSchoolTagCatalog",
    summary="本校可用标签目录（平台标签只读 + 本校扩充）",
)
async def list_school_tag_catalog(
    ctx: _Ctx,
    params: Annotated[TagCatalogListParams, Query()],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> TagCatalogListOut:
    entries = await service.list_entries(
        session,
        acting_tenant_id=ctx.tenant_id,
        tenant_ids=[PLATFORM_TENANT_ID, ctx.tenant_id],
        subject=params.subject,
        stage=params.stage,
    )
    return TagCatalogListOut(items=[_out(e) for e in entries])


@router.post(
    "/tag-catalog",
    response_model=TagCatalogItemOut,
    status_code=201,
    operation_id="createSchoolTag",
    summary="新增本校标签",
)
async def create_school_tag(
    ctx: _Ctx,
    payload: TagCatalogCreateIn,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> TagCatalogItemOut:
    row = await service.create_entry(
        session,
        tenant_id=ctx.tenant_id,
        reserved_tenant_id=PLATFORM_TENANT_ID,
        subject=payload.subject,
        stage=payload.stage,
        name=payload.name,
        parent_id=payload.parent_id,
        sort_order=payload.sort_order,
    )
    await audit(
        session,
        ctx,
        tenant_id=ctx.tenant_id,
        action=AuditAction.TAG_CATALOG_CHANGE,
        target_type="tag_catalog",
        target_id=row.id,
        detail={"ops": ["create"], "subject": row.subject, "stage": row.stage, "name": row.name},
    )
    return _out(service.CatalogEntry(row=row, usage_count=0))


@router.patch(
    "/tag-catalog/{tag_id}",
    response_model=TagCatalogItemOut,
    status_code=200,
    operation_id="updateSchoolTag",
    summary="改名 / 排序 / 调整上级 / 停用或恢复本校标签",
)
async def update_school_tag(
    ctx: _Ctx,
    tag_id: UUID,
    payload: TagCatalogPatchIn,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> TagCatalogItemOut:
    row, ops = await service.update_entry(
        session,
        tenant_id=ctx.tenant_id,
        reserved_tenant_id=PLATFORM_TENANT_ID,
        tag_id=tag_id,
        name=payload.name,
        parent_id=payload.parent_id if "parent_id" in payload.model_fields_set else service.UNSET,
        sort_order=payload.sort_order,
        retired=payload.retired,
    )
    if ops:
        await audit(
            session,
            ctx,
            tenant_id=ctx.tenant_id,
            action=AuditAction.TAG_CATALOG_CHANGE,
            target_type="tag_catalog",
            target_id=row.id,
            detail={"ops": ops, "subject": row.subject, "stage": row.stage, "name": row.name},
        )
    usage = await service.usage_of(session, row=row, acting_tenant_id=ctx.tenant_id)
    return _out(service.CatalogEntry(row=row, usage_count=usage))


@router.delete(
    "/tag-catalog/{tag_id}",
    status_code=204,
    operation_id="deleteSchoolTag",
    summary="删除未被使用的本校标签",
)
async def delete_school_tag(
    ctx: _Ctx,
    tag_id: UUID,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> Response:
    row = await service.delete_entry(session, tenant_id=ctx.tenant_id, tag_id=tag_id)
    await audit(
        session,
        ctx,
        tenant_id=ctx.tenant_id,
        action=AuditAction.TAG_CATALOG_CHANGE,
        target_type="tag_catalog",
        target_id=row.id,
        detail={"ops": ["delete"], "subject": row.subject, "stage": row.stage, "name": row.name},
    )
    return Response(status_code=204)
