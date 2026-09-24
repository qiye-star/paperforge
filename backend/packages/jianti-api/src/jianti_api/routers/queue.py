"""``/queue``：租户识题队列总览与控制（暂停/恢复/并发上限）+ 队列总览 SSE。

docs/rebuild/08 stage 08 T15。字面量路径（``""``/``/events``/``/pause``/``/resume``/
``/concurrency``），与 ``/documents/{document_id}/...`` 不共享前缀，不存在文档路由那种
"字面量必须声明在参数路径之前"的排序问题。权限统一用 ``Action.EXTRACTION_START``——T15
分派记录里这就是明确指定的动作，27 个 Action 里没有单独的"队列管理"条目，且队列的
暂停/恢复/并发本质上是同一个"教师能不能操纵自己租户的识题队列"的权限判断，与
"触发 AI 识题"是同一件事的两个方面，不需要另开一格。
"""

from __future__ import annotations

from typing import Annotated, Any
from uuid import UUID

from fastapi import APIRouter, Depends, Header
from pydantic import ConfigDict, Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sse_starlette import EventSourceResponse

from jianti_adapters.db.models.billing import TenantSettings
from jianti_adapters.db.models.ingestion import DocumentJob
from jianti_adapters.db.session import session_scope
from jianti_adapters.queue.circuit import pause_tenant, resume_tenant
from jianti_adapters.queue.progress import ProgressBus
from jianti_api.deps import get_session, progress_bus, require
from jianti_api.schemas import CamelModel
from jianti_api.sse import iter_progress_events, parse_last_event_id
from jianti_core.config import settings
from jianti_core.time import now
from jianti_core.types import TenantContext
from jianti_domains.identity.policy import Action

router = APIRouter(prefix="/queue", tags=["queue"])

_DEFAULT_PAUSE_REASON = "教师手动暂停"


class QueueOverview(CamelModel):
    """队列总览——``GET /queue``（降级轮询）与 ``streamQueueEvents`` 的 ``snapshot``
    事件共用这一个形状，与文档级 ``DocumentProgress`` 是同一套"SSE 快照与轮询响应体
    同形状"的约定（brief 明确要求"前端可无缝切换"）。

    ``counts`` 的键是 ``document_jobs.status`` 的字符串取值（``queued``/``processing``/
    ``retry_wait``/``paused``/``complete``/``failed``），不是这个模型自己的字段，所以不受
    ``alias_generator=to_camel`` 影响——前端按状态字符串直接读，不需要额外映射表。
    """

    concurrency: int
    paused: bool
    pause_reason: str | None
    failure_streak: int
    counts: dict[str, int]
    total: int


async def _load_queue_overview(session: AsyncSession, tenant_id: UUID) -> QueueOverview:
    settings_row = await session.get(TenantSettings, tenant_id)
    rows = (
        await session.execute(
            select(DocumentJob.status, func.count())
            .where(DocumentJob.tenant_id == tenant_id)
            .group_by(DocumentJob.status)
        )
    ).all()
    counts = {status.value: count for status, count in rows}
    return QueueOverview(
        concurrency=(
            settings_row.extraction_concurrency
            if settings_row is not None
            else settings.extraction_default_concurrency
        ),
        paused=bool(settings_row.extraction_paused) if settings_row is not None else False,
        pause_reason=settings_row.extraction_pause_reason if settings_row is not None else None,
        failure_streak=settings_row.extraction_failure_streak if settings_row is not None else 0,
        counts=counts,
        total=sum(counts.values()),
    )


@router.get("", response_model=QueueOverview, operation_id="getExtractionQueue", summary="识题队列总览")
async def get_extraction_queue(
    ctx: Annotated[TenantContext, Depends(require(Action.EXTRACTION_START))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> QueueOverview:
    return await _load_queue_overview(session, ctx.tenant_id)


@router.get(
    "/events",
    operation_id="streamQueueEvents",
    summary="识题队列总览 SSE",
    responses={200: {"content": {"text/event-stream": {"schema": {"type": "string"}}}}},
)
async def stream_queue_events(
    ctx: Annotated[TenantContext, Depends(require(Action.EXTRACTION_START))],
    bus: Annotated[ProgressBus, Depends(progress_bus)],
    last_event_id: Annotated[str | None, Header(alias="Last-Event-ID")] = None,
) -> EventSourceResponse:
    """租户队列总览是跨文档的，没有单独一条鉴权查询要做（``ctx`` 本身已经证明调用方是
    这个租户的成员），所以不像 ``streamDocumentEvents`` 那样需要一次显式的
    ``_get_document_or_404``。

    已知限制：``ProgressBus.subscribe()``/``current_seq()`` 的 ``seq`` 是**按文档**递增的
    计数器（见 ``jianti_adapters.queue.events`` 模块 docstring「频道与计数器 key」一节），
    没有一个跨文档的租户级单调序号——队列总览频道上转发的每条事件仍然带着它"原生"文档的
    seq 值。``Last-Event-ID`` 去重因此只在"同一份文档连续发生的事件"之间精确生效，跨文档
    比较大小没有实际意义；这是 ``ProgressBus``（Task 13，本任务不改动）本身的设计留下的
    限制，不是这个端点能修的，已记入任务报告 concerns 一节。
    """
    tenant_id = ctx.tenant_id
    after_seq = parse_last_event_id(last_event_id)

    async def _fetch_snapshot() -> tuple[int, dict[str, Any]]:
        async with session_scope() as session:
            overview = await _load_queue_overview(session, tenant_id)
        # 队列总览没有类似 ProgressSnapshot.seq 的天然计数器——恒为 0，与该 dataclass
        # 「seq 默认 0」同一个"占位，不代表没发生过事件"的约定。
        #
        # 恒 0 的 seq 曾经让这个端点的降级轮询完全失效（final review Important 1）：
        # `iter_progress_events` 的降级循环原来只在 `seq > boundary` 时才发新快照，
        # 而这里返回的 seq 永远是 0，所以 Redis 挂掉之后这条流在初始快照之后就再也
        # 不会发出任何东西。修好之后的降级循环改成"seq 前进**或** payload 变了"就发
        # （见 `jianti_api.sse` 模块 docstring），队列总览这种"没有单调计数器、只有
        # 内容会变"的取数实现因此天然被覆盖：counts/paused/failure_streak 任何一个字段
        # 变化都会触发一条新的 snapshot。这里保持返回 0 是正确的——不要为了绕开一个
        # 已经修好的 bug 而在这里伪造一个假的计数器。
        return 0, overview.model_dump(mode="json", by_alias=True)

    response = EventSourceResponse(
        iter_progress_events(bus, tenant_id, None, after_seq=after_seq, fetch_snapshot=_fetch_snapshot),
        ping=15,
    )
    response.headers["Cache-Control"] = "no-cache"
    response.headers["X-Accel-Buffering"] = "no"
    return response


class PauseQueueRequest(CamelModel):
    model_config = ConfigDict(extra="forbid")
    reason: str | None = None


class QueueActionResult(CamelModel):
    #: 被归位（重排为 ``queued``）的 ``document_jobs`` 行数——见
    #: ``jianti_adapters.queue.circuit.pause_tenant``/``resume_tenant`` 的返回值说明。
    affected: int
    overview: QueueOverview


@router.post(
    "/pause", response_model=QueueActionResult, operation_id="pauseExtractionQueue", summary="暂停识题队列"
)
async def pause_extraction_queue(
    payload: PauseQueueRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.EXTRACTION_START))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> QueueActionResult:
    affected = await pause_tenant(
        session, ctx.tenant_id, reason=payload.reason or _DEFAULT_PAUSE_REASON, now=now()
    )
    overview = await _load_queue_overview(session, ctx.tenant_id)
    return QueueActionResult(affected=affected, overview=overview)


@router.post(
    "/resume", response_model=QueueActionResult, operation_id="resumeExtractionQueue", summary="恢复识题队列"
)
async def resume_extraction_queue(
    ctx: Annotated[TenantContext, Depends(require(Action.EXTRACTION_START))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> QueueActionResult:
    affected = await resume_tenant(session, ctx.tenant_id, now=now())
    overview = await _load_queue_overview(session, ctx.tenant_id)
    return QueueActionResult(affected=affected, overview=overview)


class SetConcurrencyRequest(CamelModel):
    model_config = ConfigDict(extra="forbid")
    concurrency: int = Field(ge=1, le=100)


@router.put(
    "/concurrency",
    response_model=QueueOverview,
    operation_id="setExtractionConcurrency",
    summary="设置识题并发上限",
)
async def set_extraction_concurrency(
    payload: SetConcurrencyRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.EXTRACTION_START))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> QueueOverview:
    row = await session.get(TenantSettings, ctx.tenant_id, with_for_update=True)
    if row is None:
        row = TenantSettings(tenant_id=ctx.tenant_id)
        session.add(row)
    row.extraction_concurrency = payload.concurrency
    row.updated_at = now()
    await session.flush()
    return await _load_queue_overview(session, ctx.tenant_id)
