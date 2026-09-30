"""``GET /paper-presets``：租户成员读取组卷预设的已发布/已停用版本（阶段 14 D3，E4）。

教师端组卷、预览、打印按试卷记录的 ``settings.presetVersion`` 解析样式：新建试卷用某个键的
最大已发布版本，旧试卷继续用它创建时的版本——所以已停用版本也在这里返回（``status`` 区分），
只有草稿不外泄。权限与「我的模板」同一个 Action（``PAPER_CREATE``）。
"""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.papers.preset_repository import SqlPresetRepository
from jianti_api.deps import get_session, require
from jianti_api.paper_preset_schemas import PaperPresetsOut, version_out
from jianti_core.types import TenantContext
from jianti_domains.identity.policy import Action

router = APIRouter(prefix="/paper-presets", tags=["paper-presets"])


@router.get(
    "",
    response_model=PaperPresetsOut,
    status_code=200,
    operation_id="listPaperPresets",
    summary="组卷预设的全部可用版本（已发布 + 已停用，按 key、version 升序）",
)
async def list_paper_presets(
    _ctx: Annotated[TenantContext, Depends(require(Action.PAPER_CREATE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> PaperPresetsOut:
    rows = await SqlPresetRepository(session).list_resolvable()
    return PaperPresetsOut(presets=[version_out(row) for row in rows])
