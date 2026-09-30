"""变式生成、运行读取、采用与放弃（docs/rebuild/11 Task 9/10，§4.1）：``generateQuestionVariations``、
``getVariationRunByKey``、``getVariationRun``、``acceptVariationCandidates``、``discardVariationRun``。

R1：生成是**同步请求**——请求一直挂到工作流跑完（nginx ``/api/`` 的 ``proxy_read_timeout`` 是 3600 s；uvicorn
在客户端断开时不取消非流式请求，断网后服务端照样跑完，同键重放拿缓存）。前端在 POST 期间按幂等键轮询
``GET /variation-runs/by-key/{key}`` 拿真实阶段（R17：GET 顺带把这一条僵尸运行扫成 ``failed``）。

业务流程全在 ``jianti_adapters.bank.variation_service``，响应组装在 ``jianti_api.variation_schemas``；这里只有
请求模型、鉴权（全部 ``VARIATION_GENERATE``，R6）与状态码（新建 201、缓存重放 200）。模型依赖是
``deps.scoped_model``（配额 / 用量各开短会话）而不是 ``deps.model``：一次生成要挂好几分钟，不能让请求会话
在模型调用期间一直占着连接、停在事务里。

**字面量路径声明在参数路径之前**：``/variation-runs/by-key/{key}`` 早于 ``/variation-runs/{run_id}``。

采用（Task 10）：服务函数只返回新题 id；回执的 ``questions`` 在这里按 id 取卡片（``cards_for_ids``）再用
``build_bank_questions`` 组装——与题库列表同一份逻辑，题图 URL 现场签发。
"""

from __future__ import annotations

from typing import Annotated, Final
from uuid import UUID

from fastapi import APIRouter, Depends, Response
from pydantic import ConfigDict, Field, field_validator
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.bank.search_repository import cards_for_ids
from jianti_adapters.bank.variation_service import (
    MAX_ACCEPTED_CANDIDATES,
    StartVariationRequest,
    accept_variation_candidates,
    discard_variation_run,
    get_variation_run,
    get_variation_run_by_key,
    start_variation_run,
)
from jianti_adapters.db.enums import VariationDiagramMode, VariationQualityMode
from jianti_api.bank_schemas import build_bank_questions
from jianti_api.deps import get_session, require, scoped_model, storage
from jianti_api.schemas import CamelModel
from jianti_api.variation_schemas import VariationAcceptOut, VariationRunOut, build_run_out
from jianti_core.errors import NotFoundError
from jianti_core.types import TenantContext
from jianti_domains.bank.variations import VariationParams
from jianti_domains.enums import VariationDifficulty
from jianti_domains.identity.policy import Action
from jianti_domains.ports import ModelPort, StoragePort

router = APIRouter(tags=["variations"])

#: 客户端生成的幂等键（全局约束）。前端用 ``crypto.randomUUID()``（36 位）。
IDEMPOTENCY_KEY_PATTERN: Final[str] = r"^[A-Za-z0-9_-]{16,100}$"


class GenerateVariationsRequest(CamelModel):
    """全局约束：``count`` 1~3、``focus`` ≤ 120、``instructions`` ≤ 500、三个枚举的缺省照旧。

    长度按 Python ``len``（码点）——旧 ``boundedText`` 是 JS ``.length``（UTF-16 码元），只在
    增补平面字符（emoji 等）上差一位，参数校验不值得为它另写一个校验器（规则层的上限才按 UTF-16 数）。
    """

    model_config = ConfigDict(extra="forbid")

    count: int = Field(ge=1, le=3)
    difficulty: VariationDifficulty = VariationDifficulty.SIMILAR
    focus: str = Field(default="", max_length=120)
    instructions: str = Field(default="", max_length=500)
    quality_mode: VariationQualityMode = VariationQualityMode.REVIEWED
    diagram_mode: VariationDiagramMode = VariationDiagramMode.AUTO
    #: 命题模型；不给 = 租户默认 → 平台池默认（R15）。
    generator_profile_id: UUID | None = None
    #: 审校模型（仅 ``reviewed``）；不给 = 与命题模型同一配置、独立上下文（R15）。
    reviewer_profile_id: UUID | None = None
    idempotency_key: str = Field(pattern=IDEMPOTENCY_KEY_PATTERN)


@router.post(
    "/questions/{question_id}/variations",
    response_model=VariationRunOut,
    status_code=201,
    operation_id="generateQuestionVariations",
    summary="基于一道题库原题生成变式候选（同步：命题 → 规则层 → 审校）",
    responses={200: {"model": VariationRunOut, "description": "同一幂等键的缓存结果（cached = true）"}},
)
async def generate_question_variations(
    question_id: UUID,
    payload: GenerateVariationsRequest,
    response: Response,
    ctx: Annotated[TenantContext, Depends(require(Action.VARIATION_GENERATE))],
    session: Annotated[AsyncSession, Depends(get_session)],
    model_port: Annotated[ModelPort, Depends(scoped_model)],
    store: Annotated[StoragePort, Depends(storage)],
) -> VariationRunOut:
    """新建 201；同键且那批还在等教师处理 → 200 ``cached: true``（不再调用模型、不重复计费）。

    错误见 §4.3：同键其余状态 409 ``idempotency_conflict``（``runId``/``status``）、原题不存在 404、
    不适合生成 409 ``variation_source_ineligible``（``reason``）、规则层 / 审校拒绝 422
    ``variation_rejected``、生成期间原题变了 409 ``source_changed``、模型错误沿用 07 的既有码。
    """
    run, cached = await start_variation_run(
        session,
        ctx=ctx,
        model=model_port,
        storage=store,
        request=StartVariationRequest(
            question_id=question_id,
            params=VariationParams(
                count=payload.count,
                difficulty=payload.difficulty.value,
                focus=payload.focus,
                instructions=payload.instructions,
                quality_mode=payload.quality_mode,
                diagram_mode=payload.diagram_mode,
            ),
            idempotency_key=payload.idempotency_key,
            generator_profile_id=payload.generator_profile_id,
            reviewer_profile_id=payload.reviewer_profile_id,
        ),
    )
    if cached:
        response.status_code = 200
    return await build_run_out(session, run, cached=cached)


@router.get(
    "/variation-runs/by-key/{idempotency_key}",
    response_model=VariationRunOut,
    operation_id="getVariationRunByKey",
    summary="按幂等键读取一次变式生成（POST 期间轮询阶段用）",
)
async def get_variation_run_by_idempotency_key(
    idempotency_key: str,
    ctx: Annotated[TenantContext, Depends(require(Action.VARIATION_GENERATE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> VariationRunOut:
    """还没有这个键的运行（POST 还没走到插入那一步，或键不属于本租户）→ 404。

    路径参数不校验键的格式：不合格式的键本来就不可能有运行，轮询方拿到的是同一个 404
    （前端 ``fetchVariationRunByKey`` 把 404 当「还没有」）。
    """
    run = await get_variation_run_by_key(session, tenant_id=ctx.tenant_id, idempotency_key=idempotency_key)
    if run is None:
        raise NotFoundError()
    return await build_run_out(session, run, cached=False)


@router.get(
    "/variation-runs/{run_id}",
    response_model=VariationRunOut,
    operation_id="getVariationRun",
    summary="读取一次变式生成的运行与候选",
)
async def get_variation_run_by_id(
    run_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.VARIATION_GENERATE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> VariationRunOut:
    run = await get_variation_run(session, tenant_id=ctx.tenant_id, run_id=run_id)
    if run is None:
        raise NotFoundError()
    return await build_run_out(session, run, cached=False)


class AcceptVariationCandidatesRequest(CamelModel):
    """§4.1：``candidateIds`` 1~3 个、不重复（越界 / 重复 / 不是 uuid → 422）。顺序即入库后的题号顺序。"""

    model_config = ConfigDict(extra="forbid")

    candidate_ids: list[UUID] = Field(min_length=1, max_length=MAX_ACCEPTED_CANDIDATES)

    @field_validator("candidate_ids")
    @classmethod
    def _distinct(cls, value: list[UUID]) -> list[UUID]:
        if len(set(value)) != len(value):
            raise ValueError("候选题不能重复")
        return value


@router.post(
    "/variation-runs/{run_id}/accept",
    response_model=VariationAcceptOut,
    status_code=200,
    operation_id="acceptVariationCandidates",
    summary="采用一批变式候选中的 1~3 道，直接入题库（合成文档承载）",
)
async def accept_variation_run_candidates(
    run_id: UUID,
    payload: AcceptVariationCandidatesRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.VARIATION_GENERATE))],
    session: Annotated[AsyncSession, Depends(get_session)],
    store: Annotated[StoragePort, Depends(storage)],
) -> VariationAcceptOut:
    """未选的候选标记 ``rejected``、运行 ``complete``。

    错误：运行不存在 404；运行已入库 / 不在等待教师处理 / 候选不属于本批或已处理 / 被并发请求抢先 → 409
    ``variation_run_state_conflict``（``extra.status``）；原题被删、变了或离开题库（检查点 ③）→ 409
    ``source_changed``；候选没过规则层复验 → 422 ``variation_rejected``。
    """
    run, question_ids = await accept_variation_candidates(
        session, ctx=ctx, storage=store, run_id=run_id, candidate_ids=payload.candidate_ids
    )
    cards = await cards_for_ids(session, tenant_id=ctx.tenant_id, user_id=ctx.user_id, ids=question_ids)
    questions = await build_bank_questions(
        session, store, tenant_id=ctx.tenant_id, user_id=ctx.user_id, questions=cards
    )
    return VariationAcceptOut(run_id=run.id, accepted=len(question_ids), questions=questions)


@router.post(
    "/variation-runs/{run_id}/discard",
    response_model=VariationRunOut,
    status_code=200,
    operation_id="discardVariationRun",
    summary="放弃一批变式候选（已放弃时幂等）",
)
async def discard_variation_run_candidates(
    run_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.VARIATION_GENERATE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> VariationRunOut:
    """候选全部 ``rejected``、运行 ``cancelled``；已 ``cancelled`` → 原样 200；其余状态 → 409
    ``variation_run_state_conflict``；运行不存在 404。"""
    run = await discard_variation_run(session, tenant_id=ctx.tenant_id, run_id=run_id)
    return await build_run_out(session, run, cached=False)
