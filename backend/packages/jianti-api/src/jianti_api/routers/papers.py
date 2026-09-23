"""``/paper-library``、``/papers``：试卷、组卷、打印数据。旧系统三处无 HTTP 端点的 Server

Component 函数（``getPaperLibrary``/``getPaperData``/``getPaperPrintData``）在这里补齐契约
（docs/rebuild/06 §五），实现留给 12 阶段（教师端 · 组卷与打印）。
"""

from __future__ import annotations

from typing import Annotated, Any
from uuid import UUID

from fastapi import APIRouter, Depends

from jianti_api.deps import require
from jianti_api.routers.questions import QuestionOut
from jianti_api.schemas import CamelModel
from jianti_core.errors import NotImplementedYetError
from jianti_core.types import TenantContext
from jianti_domains.identity.policy import Action

router = APIRouter(tags=["papers"])


class PaperFolderOut(CamelModel):
    id: UUID
    parent_id: UUID | None
    name: str


class PaperSummaryOut(CamelModel):
    id: UUID
    folder_id: UUID | None
    title: str
    subtitle: str
    question_count: int
    subject: str
    stage: str


class PaperLibraryOut(CamelModel):
    folders: list[PaperFolderOut]
    papers: list[PaperSummaryOut]


@router.get(
    "/paper-library",
    response_model=PaperLibraryOut,
    operation_id="getPaperLibrary",
    summary="组卷库：文件夹树 + 试卷列表（契约占位，实现见 12）",
)
async def get_paper_library(
    ctx: Annotated[TenantContext, Depends(require(Action.PAPER_CREATE))],
) -> PaperLibraryOut:
    raise NotImplementedYetError(stage="12")


class PaperOut(CamelModel):
    id: UUID
    title: str
    subtitle: str
    settings: dict[str, Any]
    questions: list[QuestionOut]


@router.get(
    "/papers/{paper_id}",
    response_model=PaperOut,
    operation_id="getPaper",
    summary="试卷详情，含组卷设置（契约占位，实现见 12）",
)
async def get_paper(
    paper_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.PAPER_CREATE))],
) -> PaperOut:
    raise NotImplementedYetError(stage="12")


class PrintAssetOut(CamelModel):
    id: UUID
    #: 预签名 GET URL——不内联 base64（docs/rebuild/06 §4.7；取代旧系统
    #: ``getPaperPrintData`` 把裁剪图塞进 data: URL 的做法）。签发失败时为 None。
    url: str | None
    label: str


class PrintQuestionOut(CamelModel):
    id: UUID
    number: str
    stem: str
    assets: list[PrintAssetOut]


class PaperPrintDataOut(CamelModel):
    id: UUID
    title: str
    subtitle: str
    settings: dict[str, Any]
    questions: list[PrintQuestionOut]


@router.get(
    "/papers/{paper_id}/print-data",
    response_model=PaperPrintDataOut,
    operation_id="getPaperPrintData",
    summary="打印数据，题图为预签名 URL（契约占位，实现见 12）",
)
async def get_paper_print_data(
    paper_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.PAPER_PRINT))],
) -> PaperPrintDataOut:
    raise NotImplementedYetError(stage="12")
