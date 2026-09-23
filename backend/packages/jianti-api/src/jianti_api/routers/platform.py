"""``/platform/*``：全部挂 ``require_ops``，业务池 token 一律 404（jianti-api/CLAUDE.md）。

**本阶段只放一个最小探针 ``GET /platform/tenants``**，唯一目的是让 05 的验收清单第 6/9/10 条
（业务池 token 打运营端点 → 404；运营池 token 能访问运营端点）有一个真实端点可打。
真正的租户管理（创建/停用、配额、审核）是 14 阶段（B 端 · 运营与学校管理）的工作，
届时这个文件会被替换成完整实现，不是在这里逐步长大。

``require_ops`` **挂在 router 级的 ``dependencies=``**，不是逐端点挂——06 收紧的一条规则：
14 阶段往这个 router 加新端点时，少写一个装饰器就会把运营端点漏给业务池 token 的旧写法，
挂在 router 上就不存在这个漏洞（新端点自动继承）。
"""

from __future__ import annotations

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models.identity import Tenant
from jianti_api.deps import get_session, require_ops
from jianti_api.schemas import CamelModel

router = APIRouter(prefix="/platform", tags=["platform"], dependencies=[Depends(require_ops)])


class TenantOut(CamelModel):
    id: UUID
    name: str
    kind: str
    status: str


class TenantListResponse(CamelModel):
    items: list[TenantOut]


@router.get("/tenants", response_model=TenantListResponse, operation_id="listPlatformTenantsProbe")
async def list_tenants(
    session: Annotated[AsyncSession, Depends(get_session)],
) -> TenantListResponse:
    rows = (await session.execute(select(Tenant).order_by(Tenant.name))).scalars().all()
    return TenantListResponse(
        items=[TenantOut(id=t.id, name=t.name, kind=t.kind.value, status=t.status.value) for t in rows]
    )
