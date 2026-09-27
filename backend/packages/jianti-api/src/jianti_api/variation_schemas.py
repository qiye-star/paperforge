"""变式运行的响应模型与组装（docs/rebuild/11 §4.2，Task 9；采用 / 放弃端点 Task 10 复用）。

``VariationRunOut`` 由 ``build_run_out`` 从一行 ``variation_runs`` + 它的候选组装：

- ``workflow`` 读 ``result_json``（``summarize_outcome`` 的 snake_case 键 + ``stage_history`` +
  Task 10 的 ``accepted_candidate_ids``），缺键给默认值——运行还没跑到那一步时就是缺的；两个模型 id
  缺省回落到运行行上的两列（创建时就记下了）；
- ``errorCode`` 读 ``result_json.error_code``（失败时由服务写入）；
- ``candidates`` 按 ``ordinal``，只在 ``awaiting_teacher`` / ``complete`` / ``cancelled`` 时非空；
- ``diagramPreviewUrl`` = ``data:image/png;base64,`` + 题图 DSL 渲染成的 PNG（旧 ``runResponse``）。

``VariationReviewOut`` 在 ``bank_schemas``（题库卡片的变式审校记录与候选的审校记录是同一个形状），这里导入，
不重新定义同名模型（撞名会被 OpenAPI 改写成前缀长名）。

``VariationAcceptOut``（Task 10，``acceptVariationCandidates`` 的回执）：``questions`` 是新入库的变式题卡片
（``BankQuestionOut``，与题库列表同一份组装），前端拿它直接插进当前列表、不必再拉一次总览。
"""

from __future__ import annotations

import asyncio
import base64
from datetime import datetime
from typing import Any
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.bank.diagram_raster import render_diagram_png
from jianti_adapters.bank.variation_service import CANDIDATE_STATUSES
from jianti_adapters.db.enums import (
    QuestionType,
    VariationCandidateStatus,
    VariationDiagramMode,
    VariationQualityMode,
    VariationRunStatus,
)
from jianti_adapters.db.models.bank import VariationCandidate, VariationRun
from jianti_api.bank_schemas import BankQuestionOut, VariationReviewOut
from jianti_api.schemas import CamelModel
from jianti_core.errors import JiantiError
from jianti_domains.bank.diagrams import DiagramError, render_question_diagram_svg
from jianti_domains.enums import VariationDifficulty


class VariationStageOut(CamelModel):
    stage: VariationRunStatus
    at: datetime


class VariationWorkflowOut(CamelModel):
    """可追溯信息（规格 §4.2「阶段可追溯」）：阶段、命题 / 审校模型、规则层淘汰、审校结论、教师选择。"""

    generator: str | None
    generator_profile_id: UUID | None
    reviewer: str | None
    reviewer_profile_id: UUID | None
    rejected_candidate_count: int
    rejected_reasons: list[str]
    passed: int
    revised: int
    rules_passed: int
    diagrams: int
    stage_history: list[VariationStageOut]
    accepted_candidate_ids: list[UUID]


class VariationOptionOut(CamelModel):
    key: str
    content: str


class VariationContentOut(CamelModel):
    """候选题的内容（``ValidatedVariation.to_content_json()`` 落库的那份，键本来就是 camelCase）。"""

    type: QuestionType
    stem: str
    options: list[VariationOptionOut]
    answer: str
    analysis: str
    tags: list[str]
    change_note: str
    #: 题图 DSL（``jianti_domains.bank.diagrams``）；无图为 ``null``。
    diagram: dict[str, Any] | None


class VariationCandidateOut(CamelModel):
    id: UUID
    ordinal: int
    status: VariationCandidateStatus
    question: VariationContentOut
    diagram_preview_url: str | None
    review: VariationReviewOut


class VariationRunOut(CamelModel):
    run_id: UUID
    status: VariationRunStatus
    #: 同键重放命中 ``awaiting_teacher`` 的缓存（POST 200）；GET 恒为 ``false``。
    cached: bool
    quality_mode: VariationQualityMode
    diagram_mode: VariationDiagramMode
    difficulty: VariationDifficulty
    requested_count: int
    #: 原题（主版本，R20）；原题被删后为 ``null``（外键 ``SET NULL``）。
    source_question_id: UUID | None
    error: str | None
    error_code: str | None
    created_at: datetime
    updated_at: datetime
    completed_at: datetime | None
    workflow: VariationWorkflowOut
    candidates: list[VariationCandidateOut]


class VariationAcceptOut(CamelModel):
    """采用回执（§4.1）：``accepted`` 是新入库的题数，``questions`` 按请求里 ``candidateIds`` 的顺序。"""

    run_id: UUID
    accepted: int
    questions: list[BankQuestionOut]


def _workflow_out(run: VariationRun) -> VariationWorkflowOut:
    data: dict[str, Any] = dict(run.result_json or {})
    return VariationWorkflowOut(
        generator=data.get("generator"),
        generator_profile_id=data.get("generator_profile_id") or run.generator_profile_id,
        reviewer=data.get("reviewer"),
        reviewer_profile_id=data.get("reviewer_profile_id") or run.reviewer_profile_id,
        rejected_candidate_count=int(data.get("rejected_candidate_count") or 0),
        rejected_reasons=list(data.get("rejected_reasons") or []),
        passed=int(data.get("passed") or 0),
        revised=int(data.get("revised") or 0),
        rules_passed=int(data.get("rules_passed") or 0),
        diagrams=int(data.get("diagrams") or 0),
        stage_history=[VariationStageOut.model_validate(entry) for entry in data.get("stage_history") or []],
        accepted_candidate_ids=list(data.get("accepted_candidate_ids") or []),
    )


def _render_preview(diagram: dict[str, Any]) -> str | None:
    """题图 DSL → PNG data URL。读路径不因为一份渲染不出来的历史题图让整条运行 500——没有预览而已。"""
    try:
        png = render_diagram_png(render_question_diagram_svg(diagram))
    except (DiagramError, JiantiError):
        return None
    return "data:image/png;base64," + base64.b64encode(png).decode("ascii")


async def _candidate_out(candidate: VariationCandidate) -> VariationCandidateOut:
    content = VariationContentOut.model_validate(candidate.content_json)
    # resvg 栅格化是纯 CPU 活，挪到线程里做，不堵事件循环（一批最多 3 张）。
    preview = await asyncio.to_thread(_render_preview, content.diagram) if content.diagram else None
    return VariationCandidateOut(
        id=candidate.id,
        ordinal=candidate.ordinal,
        status=candidate.status,
        question=content,
        diagram_preview_url=preview,
        review=VariationReviewOut.model_validate(candidate.review_json),
    )


async def build_run_out(session: AsyncSession, run: VariationRun, *, cached: bool) -> VariationRunOut:
    """一行运行 → ``VariationRunOut``（§4.2）。候选一条查询取回，按 ``ordinal``。"""
    candidates: list[VariationCandidateOut] = []
    if run.status in CANDIDATE_STATUSES:
        rows = (
            await session.execute(
                select(VariationCandidate)
                .where(VariationCandidate.tenant_id == run.tenant_id, VariationCandidate.run_id == run.id)
                .order_by(VariationCandidate.ordinal)
            )
        ).scalars()
        candidates = [await _candidate_out(row) for row in rows]
    data: dict[str, Any] = run.result_json or {}
    return VariationRunOut(
        run_id=run.id,
        status=run.status,
        cached=cached,
        quality_mode=run.quality_mode,
        diagram_mode=run.diagram_mode,
        difficulty=VariationDifficulty(run.difficulty),
        requested_count=run.requested_count,
        source_question_id=run.source_question_id,
        error=run.error,
        error_code=data.get("error_code"),
        created_at=run.created_at,
        updated_at=run.updated_at,
        completed_at=run.completed_at,
        workflow=_workflow_out(run),
        candidates=candidates,
    )


__all__ = [
    "VariationAcceptOut",
    "VariationCandidateOut",
    "VariationContentOut",
    "VariationOptionOut",
    "VariationRunOut",
    "VariationStageOut",
    "VariationWorkflowOut",
    "build_run_out",
]
