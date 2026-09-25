"""``/tenant``：当前租户设置。旧系统只有 PATCH，没有 GET（``lib/school-workflow.ts::

getTeacherMode`` 是直连数据库的裸字符串），补齐读端点见 docs/rebuild/06 §五。

没有哪一个 ``Action`` 精确对应"读取本租户设置"——它不是任何一行权限矩阵描述的具体业务能力，
只要是租户成员就该能看到自己空间的设置，所以这里只挂 ``current_tenant``，不额外挂
``require(action)``。
"""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.enums import TeacherMode
from jianti_adapters.db.models.billing import TenantSettings
from jianti_api.deps import current_tenant, get_session
from jianti_api.schemas import CamelModel
from jianti_core.types import TenantContext

router = APIRouter(prefix="/tenant", tags=["tenant"])


class TenantSettingsOut(CamelModel):
    #: "personal" | "school"，旧系统 TeacherMode 的直接移植。
    teacher_mode: str


@router.get(
    "/settings",
    response_model=TenantSettingsOut,
    operation_id="getTenantSettings",
    summary="当前租户设置",
)
async def get_tenant_settings(
    ctx: Annotated[TenantContext, Depends(current_tenant)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> TenantSettingsOut:
    """读 ``tenant_settings`` 当前租户那一行，只回 ``teacherMode``。

    租户**不会**在被创建时自动获得一行 ``tenant_settings``（seed 路径只建 ``tenants`` 行；
    其余列有 ``mapped_column(default=...)`` 的 ORM 侧默认值，但那是 INSERT 时才生效的服务端
    /客户端默认，没有行就等于没有值）——所以"没有行"是常见路径，不是异常。GET 不得写库，
    这里直接返回列默认值 ``TeacherMode.PERSONAL``（``TenantSettings.teacher_mode`` 的声明
    默认，与旧系统 ``getTeacherMode()`` 缺省一致），**不**走 ``models.py::_ensure_tenant_settings``
    那种 get-or-create——那会把一次读取变成一次 INSERT。
    """
    row = await session.get(TenantSettings, ctx.tenant_id)
    mode = row.teacher_mode if row is not None else TeacherMode.PERSONAL
    return TenantSettingsOut(teacher_mode=mode.value)
