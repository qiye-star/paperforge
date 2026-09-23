"""``/bank``：题库总览复合端点。旧系统 ``getBankData(ownerId)``（Server Component 直连数据库，

没有 HTTP 端点）——补齐它的契约是 docs/rebuild/06 §五的 7 个缺失读端点之一，实现留给 11 阶段。
"""

from __future__ import annotations

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends

from jianti_api.deps import require
from jianti_api.pagination import Pagination
from jianti_api.routers.questions import QuestionOut
from jianti_api.schemas import CamelModel
from jianti_core.errors import NotImplementedYetError
from jianti_core.types import TenantContext
from jianti_domains.identity.policy import Action

router = APIRouter(prefix="/bank", tags=["bank"])


class BankStatsOut(CamelModel):
    total: int
    approved: int
    with_assets: int
    papers: int


class FacetCountOut(CamelModel):
    value: str
    count: int


class BankFacetsOut(CamelModel):
    grades: list[FacetCountOut]
    regions: list[FacetCountOut]
    textbooks: list[FacetCountOut]


class BankProfileOut(CamelModel):
    region: str
    textbook: str
    grades: list[str]


class QuestionFolderOut(CamelModel):
    id: UUID
    parent_id: UUID | None
    name: str
    question_count: int


class QuestionSourceOut(CamelModel):
    id: UUID
    name: str
    year: int | None
    exam_type: str | None
    region: str | None
    textbook: str | None
    school: str | None


class BankOverviewOut(CamelModel):
    items: list[QuestionOut]
    pagination: Pagination
    stats: BankStatsOut
    tags: list[str]
    sources: list[QuestionSourceOut]
    folders: list[QuestionFolderOut]
    facets: BankFacetsOut
    profile: BankProfileOut


@router.get(
    "/overview",
    response_model=BankOverviewOut,
    operation_id="getBankOverview",
    summary="题库总览（契约占位，实现见 11；一次性替代旧系统 5~6 个往返）",
)
async def get_bank_overview(
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_SEARCH_OWN))],
) -> BankOverviewOut:
    raise NotImplementedYetError(stage="11")
