"""``/tenant``：当前租户设置。旧系统只有 PATCH，没有 GET（``lib/school-workflow.ts::

getTeacherMode`` 是直连数据库的裸字符串），补齐读端点见 docs/rebuild/06 §五。

没有哪一个 ``Action`` 精确对应"读取本租户设置"——它不是任何一行权限矩阵描述的具体业务能力，
只要是租户成员就该能看到自己空间的设置，所以这里只挂 ``current_tenant``，不额外挂
``require(action)``。
"""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends

from jianti_api.deps import current_tenant
from jianti_api.schemas import CamelModel
from jianti_core.errors import NotImplementedYetError
from jianti_core.types import TenantContext

router = APIRouter(prefix="/tenant", tags=["tenant"])


class TenantSettingsOut(CamelModel):
    #: "personal" | "school"，旧系统 TeacherMode 的直接移植。
    teacher_mode: str


@router.get(
    "/settings",
    response_model=TenantSettingsOut,
    operation_id="getTenantSettings",
    summary="当前租户设置（契约占位，实现见 10）",
)
async def get_tenant_settings(
    ctx: Annotated[TenantContext, Depends(current_tenant)],
) -> TenantSettingsOut:
    raise NotImplementedYetError(stage="10")
