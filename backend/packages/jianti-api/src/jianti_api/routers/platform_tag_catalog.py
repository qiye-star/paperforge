"""``/platform/tag-catalog``：运营维护全平台公共标签目录（阶段 14 D2）。

行挂在平台租户下。已被题目使用的标签不能改名、不能删除，只能停用（``retired``）；停用后从识题分类与变式生成
的词表里消失，题上已有的标签不动。所有变更写审计 ``tag_catalog.change``（``tenant_id`` = 平台租户）。
"""

from __future__ import annotations

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Response
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.admin import tag_catalog as service
from jianti_adapters.auth.claims import TokenClaims
from jianti_api.audit import audit
from jianti_api.deps import current_claims, get_session, require_ops
from jianti_api.tag_catalog_schemas import (
    TagCatalogCreateIn,
    TagCatalogItemOut,
    TagCatalogListOut,
    TagCatalogListParams,
    TagCatalogPatchIn,
    entry_out,
)
from jianti_core.types import PLATFORM_TENANT_ID
from jianti_domains.audit import AuditAction

router = APIRouter(prefix="/platform", tags=["platform"], dependencies=[Depends(require_ops)])


def _out(entry: service.CatalogEntry) -> TagCatalogItemOut:
    return entry_out(entry, read_only=False, scope="platform")


@router.get(
    "/tag-catalog",
    response_model=TagCatalogListOut,
    status_code=200,
    operation_id="listPlatformTagCatalog",
    summary="平台标签目录",
)
async def list_platform_tag_catalog(
    params: Annotated[TagCatalogListParams, Query()],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> TagCatalogListOut:
    entries = await service.list_entries(
        session,
        acting_tenant_id=PLATFORM_TENANT_ID,
        tenant_ids=[PLATFORM_TENANT_ID],
        subject=params.subject,
        stage=params.stage,
    )
    return TagCatalogListOut(items=[_out(e) for e in entries])


@router.post(
    "/tag-catalog",
    response_model=TagCatalogItemOut,
    status_code=201,
    operation_id="createPlatformTag",
    summary="新增平台标签",
)
async def create_platform_tag(
    payload: TagCatalogCreateIn,
    claims: Annotated[TokenClaims, Depends(current_claims)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> TagCatalogItemOut:
    row = await service.create_entry(
        session,
        tenant_id=PLATFORM_TENANT_ID,
        reserved_tenant_id=None,
        subject=payload.subject,
        stage=payload.stage,
        name=payload.name,
        parent_id=payload.parent_id,
        sort_order=payload.sort_order,
    )
    await audit(
        session,
        claims,
        tenant_id=PLATFORM_TENANT_ID,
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
    operation_id="updatePlatformTag",
    summary="改名 / 排序 / 调整上级 / 停用或恢复平台标签",
)
async def update_platform_tag(
    tag_id: UUID,
    payload: TagCatalogPatchIn,
    claims: Annotated[TokenClaims, Depends(current_claims)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> TagCatalogItemOut:
    row, ops = await service.update_entry(
        session,
        tenant_id=PLATFORM_TENANT_ID,
        reserved_tenant_id=None,
        tag_id=tag_id,
        name=payload.name,
        parent_id=payload.parent_id if "parent_id" in payload.model_fields_set else service.UNSET,
        sort_order=payload.sort_order,
        retired=payload.retired,
    )
    if ops:
        await audit(
            session,
            claims,
            tenant_id=PLATFORM_TENANT_ID,
            action=AuditAction.TAG_CATALOG_CHANGE,
            target_type="tag_catalog",
            target_id=row.id,
            detail={"ops": ops, "subject": row.subject, "stage": row.stage, "name": row.name},
        )
    usage = await service.usage_of(session, row=row, acting_tenant_id=PLATFORM_TENANT_ID)
    return _out(service.CatalogEntry(row=row, usage_count=usage))


@router.delete(
    "/tag-catalog/{tag_id}",
    status_code=204,
    operation_id="deletePlatformTag",
    summary="删除未被使用的平台标签",
)
async def delete_platform_tag(
    tag_id: UUID,
    claims: Annotated[TokenClaims, Depends(current_claims)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> Response:
    row = await service.delete_entry(session, tenant_id=PLATFORM_TENANT_ID, tag_id=tag_id)
    await audit(
        session,
        claims,
        tenant_id=PLATFORM_TENANT_ID,
        action=AuditAction.TAG_CATALOG_CHANGE,
        target_type="tag_catalog",
        target_id=row.id,
        detail={"ops": ["delete"], "subject": row.subject, "stage": row.stage, "name": row.name},
    )
    return Response(status_code=204)
