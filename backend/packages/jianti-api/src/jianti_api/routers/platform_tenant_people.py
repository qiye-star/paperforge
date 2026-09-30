"""``GET /platform/tenants/{tenantId}/people``：运营查看任一学校的人员与班级关系（阶段 14 R2）。

router 级 ``require_ops``；租户不存在或是平台租户 → 404。与 ``/school/people`` 同一 schema。
"""

from __future__ import annotations

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.school.people_repository import ensure_managed_school, load_people
from jianti_api.deps import get_session, require_ops
from jianti_api.routers.school_people import people_out
from jianti_api.school_people_schemas import PeopleParams, TenantPeopleOut

router = APIRouter(prefix="/platform", tags=["platform"], dependencies=[Depends(require_ops)])


@router.get(
    "/tenants/{tenant_id}/people",
    response_model=TenantPeopleOut,
    status_code=200,
    operation_id="getPlatformTenantPeople",
    summary="租户人员与班级关系",
)
async def get_platform_tenant_people(
    tenant_id: UUID,
    session: Annotated[AsyncSession, Depends(get_session)],
    params: Annotated[PeopleParams, Query()],
) -> TenantPeopleOut:
    await ensure_managed_school(session, tenant_id)
    return people_out(await load_people(session, tenant_id, include_archived=params.include_archived))
