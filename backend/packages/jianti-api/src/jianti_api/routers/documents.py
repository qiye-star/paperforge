"""``/documents``：原卷、页面、识题任务、审核（本阶段只落地详情查询 + 页面上传确认，

其余见 docs/rebuild/06 §五）。"""

from __future__ import annotations

from datetime import datetime
from typing import Annotated, Any, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Header
from pydantic import ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.exc import NoResultFound
from sqlalchemy.ext.asyncio import AsyncSession
from sse_starlette import EventSourceResponse

from jianti_adapters.db.enums import ContentKind, DocumentStatus
from jianti_adapters.db.models.ingestion import Document, DocumentJob, Page
from jianti_adapters.db.repository import TenantRepository
from jianti_adapters.db.session import session_scope
from jianti_adapters.ingestion.repository import enqueue_document_extraction
from jianti_adapters.queue.events import ProgressSnapshot
from jianti_adapters.queue.progress import ProgressBus, load_snapshot
from jianti_adapters.storage.validation import confirm_uploaded_image
from jianti_api.deps import get_session, progress_bus, require, storage, task_queue
from jianti_api.files_acl import authorize_key
from jianti_api.routers.questions import QuestionOut
from jianti_api.schemas import CamelModel
from jianti_api.sse import iter_progress_events, parse_last_event_id
from jianti_core.errors import (
    InvalidStorageKeyError,
    NotFoundError,
    NotImplementedYetError,
    PageContentLockedError,
)
from jianti_core.types import TenantContext
from jianti_domains.identity.policy import Action
from jianti_domains.ports import StoragePort, TaskQueuePort
from jianti_domains.storage_keys import DocumentKey, Purpose, parse_key

router = APIRouter(prefix="/documents", tags=["documents"])


class DocumentOut(CamelModel):
    id: UUID
    name: str
    mime_type: str
    status: DocumentStatus
    content_kind: ContentKind | None
    page_count: int
    subject: str | None
    grade: str | None
    source_year: int | None
    source_exam_type: str | None
    source_region: str | None
    source_textbook: str | None
    source_school: str | None
    error: str | None


class _DocumentRepository(TenantRepository[Document]):
    model = Document


@router.get("/{document_id}", response_model=DocumentOut, operation_id="getDocument", summary="原卷详情")
async def get_document(
    document_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> DocumentOut:
    document = await _DocumentRepository(session, ctx.tenant_id).get(document_id)
    if document is None:
        raise NotFoundError()
    return DocumentOut.model_validate(document)


# ── 识题队列：入队 / SSE 进度 / 降级轮询（docs/rebuild/08 stage 08 T15） ─────────────


async def _get_document_or_404(session: AsyncSession, ctx: TenantContext, document_id: UUID) -> Document:
    """租户归属校验：**每一条**新路由的第一步，见 Task 12 review 传下来的规则——
    ``SqlExtractionRepository`` 对 ``tenant_id``/``document_id`` 没有二次校验，一律信任
    构造时传入的值，所以在构造任何仓储/发布器/队列调用之前，必须先用
    ``TenantRepository(session, ctx.tenant_id).get(document_id)`` 确认这份文档确实属于
    当前租户——不属于就是 404，不是 403，不泄露"这份文档是否存在"。
    """
    document = await _DocumentRepository(session, ctx.tenant_id).get(document_id)
    if document is None:
        raise NotFoundError()
    return document


async def _assert_job_exists(session: AsyncSession, document_id: UUID) -> None:
    """``load_snapshot()`` 内部的 ``.one()`` 在没有 ``document_jobs`` 行时会抛
    ``sqlalchemy.exc.NoResultFound``——在打开 SSE 流/回答轮询请求之前先检查一遍，让
    "这份文档从未提交过识题任务"也是一个干净的、流打开之前的 404，而不是流建立之后才
    在生成器内部炸出来的异常。**这是在 ``_get_document_or_404`` 已经确认租户归属之后
    才做的第二次检查**，不是租户隔离的替代品。
    """
    exists = (
        await session.execute(select(DocumentJob.document_id).where(DocumentJob.document_id == document_id))
    ).first()
    if exists is None:
        raise NotFoundError("该文档尚未提交识题任务")


class DocumentProgress(CamelModel):
    """字段名与 ``jianti_adapters.queue.events.ProgressSnapshot`` 逐字对齐——
    ``DocumentProgress.model_validate(snapshot, from_attributes=True)`` 直接从那个
    dataclass 转换,见其 docstring「``seq`` 默认 0」一节。SSE 的 ``snapshot`` 事件与
    ``getDocumentProgress`` 的响应体共用这一个形状（brief 明确要求"前端可无缝切换"）。
    """

    document_id: UUID
    job_status: str
    document_status: str
    phase: str | None
    message: str | None
    attempt: int
    max_attempts: int
    next_attempt_at: datetime | None
    last_error: str | None
    question_total: int | None
    completed_question_numbers: list[dict[str, str]]
    completed_count: int
    percent: int
    lease_expires_at: datetime | None
    worker_alive: bool
    paused: bool
    pause_reason: str | None
    failure_streak: int
    seq: int
    updated_at: datetime


def _document_progress_payload(snapshot: ProgressSnapshot) -> dict[str, Any]:
    """``DocumentProgress`` 的 camelCase JSON dict——SSE ``data`` 字段与轮询响应体共用。"""
    return DocumentProgress.model_validate(snapshot, from_attributes=True).model_dump(
        mode="json", by_alias=True
    )


async def _load_document_snapshot(bus: ProgressBus, tenant_id: UUID, document_id: UUID) -> ProgressSnapshot:
    """SSE 生成器与轮询端点共用的取数函数——每次都开一条独立的短
    ``session_scope()``，不持有调用方的请求级 ``AsyncSession``（一条 SSE 连接能活好几
    分钟，50 个标签页就能抽干连接池，见 brief「不要把请求的 AsyncSession 攥在流的整个
    生命周期里」）。``current_seq()`` 读 Redis 失败时退化成 ``seq=0``——快照本身仍然
    有效（真相在数据库里），只是展示层的 seq 没有 Redis 的辅助信息，不该因此让整个
    请求失败。
    """
    try:
        seq = await bus.current_seq(document_id)
    except Exception:  # Redis 抖动不该让快照读取失败，见函数 docstring
        seq = 0
    async with session_scope() as session:
        try:
            return await load_snapshot(session, tenant_id, document_id, seq=seq)
        except NoResultFound as exc:
            raise NotFoundError("该文档尚未提交识题任务") from exc


class QueueDocumentRequest(CamelModel):
    model_config = ConfigDict(extra="forbid")
    profile_id: UUID | None = None
    #: 路径 A 对整份文档的完整解析结果（docs/rebuild/08b §3.3）——教师点击"开始识别"
    #: 时随此次入队一起提交，这是路径 A 全部页面 + XObject 图片都已上传完毕之后的
    #: 自然时机。存进 `documents.text_parse_result`（可空 JSONB），供 worker 端
    #: `assemble_extraction_request()` 读取。省略/传 `None` 就是没有路径 A 结果，
    #: 管道恒走 `vision_single`，与阶段 08 现状完全一致——这正是 08b「回退方案」的
    #: 字面实现：前端不填这个字段，系统就整体退回纯视觉。
    #: 具体 JSON 形状见 `jianti_domains.ingestion.parse_result_json`。
    text_parse_result: dict[str, Any] | None = None


class QueueDocumentResult(CamelModel):
    document_id: UUID
    #: ``TaskQueuePort.enqueue_extraction()`` 的返回值——``False`` 只表示"已经有同一个
    #: document_id 的任务在队列里/正在跑"，不是失败，调用方不需要特殊处理。
    queued: bool


@router.post(
    "/{document_id}/queue",
    response_model=QueueDocumentResult,
    status_code=202,
    operation_id="queueDocumentExtraction",
    summary="提交识题任务入队",
)
async def queue_document_extraction(
    document_id: UUID,
    payload: QueueDocumentRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.EXTRACTION_START))],
    session: Annotated[AsyncSession, Depends(get_session)],
    queue: Annotated[TaskQueuePort, Depends(task_queue)],
) -> QueueDocumentResult:
    document = await _get_document_or_404(session, ctx, document_id)
    # ORM 对象已经 attach 在这个事务的 session 上——直接赋值即可，不需要单独一条
    # UPDATE 语句，SQLAlchemy 的 unit-of-work 会在下面的 commit() 里一并写出。
    document.text_parse_result = payload.text_parse_result

    await enqueue_document_extraction(
        session, tenant_id=ctx.tenant_id, document_id=document_id, profile_id=payload.profile_id
    )
    # 必须先让 document_jobs 那一行落库可见,再去信号任务队列——arq 那一侧几乎立即尝试
    # claim_job(),worker 走的是另一条数据库连接,看不到本连接尚未提交的行。
    # jianti_worker.tasks.dispatch.dispatch_tick 的 1Hz 扫描本来就是这条竞态的安全网
    # （错过这次信号,≤1 秒后自然被重新派发),这里提前 commit 只是省掉那最多 1 秒的尾
    # 延迟,不是纠正一个否则会丢任务的 bug。
    await session.commit()
    queued = await queue.enqueue_extraction(tenant_id=ctx.tenant_id, document_id=document_id)
    return QueueDocumentResult(document_id=document_id, queued=queued)


@router.get(
    "/{document_id}/events",
    operation_id="streamDocumentEvents",
    summary="识题进度 SSE",
    responses={200: {"content": {"text/event-stream": {"schema": {"type": "string"}}}}},
)
async def stream_document_events(
    document_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.EXTRACTION_START))],
    session: Annotated[AsyncSession, Depends(get_session)],
    bus: Annotated[ProgressBus, Depends(progress_bus)],
    last_event_id: Annotated[str | None, Header(alias="Last-Event-ID")] = None,
) -> EventSourceResponse:
    """跨租户/不存在一律在**打开流之前**就 404——注入的 ``session`` 只用于这一次鉴权查询，
    生成器内部（``jianti_api.sse.iter_progress_events``）不会再碰它，见该模块 docstring。
    """
    await _get_document_or_404(session, ctx, document_id)
    await _assert_job_exists(session, document_id)

    tenant_id = ctx.tenant_id
    after_seq = parse_last_event_id(last_event_id)

    async def _fetch_snapshot() -> tuple[int, dict[str, Any]]:
        snapshot = await _load_document_snapshot(bus, tenant_id, document_id)
        return snapshot.seq, _document_progress_payload(snapshot)

    events = iter_progress_events(
        bus, tenant_id, document_id, after_seq=after_seq, fetch_snapshot=_fetch_snapshot
    )
    response = EventSourceResponse(events, ping=15)
    # 纵深防御：nginx 侧 `proxy_buffering off` 已在 03 阶段配好，这里再发一遍,防的是
    # "不是我们家的代理"（brief 原话）。
    response.headers["Cache-Control"] = "no-cache"
    response.headers["X-Accel-Buffering"] = "no"
    return response


@router.get(
    "/{document_id}/progress",
    response_model=DocumentProgress,
    operation_id="getDocumentProgress",
    summary="识题进度（降级轮询）",
)
async def get_document_progress(
    document_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.EXTRACTION_START))],
    session: Annotated[AsyncSession, Depends(get_session)],
    bus: Annotated[ProgressBus, Depends(progress_bus)],
) -> DocumentProgress:
    await _get_document_or_404(session, ctx, document_id)
    await _assert_job_exists(session, document_id)
    try:
        seq = await bus.current_seq(document_id)
    except Exception:  # 同 _load_document_snapshot，Redis 抖动不阻断轮询
        seq = 0
    snapshot = await load_snapshot(session, ctx.tenant_id, document_id, seq=seq)
    return DocumentProgress.model_validate(snapshot, from_attributes=True)


class ConfirmPageUploadRequest(CamelModel):
    #: 上传票据签发时服务端拼出的 key（见 jianti_api.routers.files.build_upload_key），
    #: 客户端原样带回来，不是自己构造的。
    key: str
    page_number: int = Field(ge=1)
    content_type: str
    width: int = Field(gt=0)
    height: int = Field(gt=0)
    checksum: str | None = None
    #: 浏览器渲染这一页时 pdf.js `getTextContent()` 的阅读顺序重建结果——双路解析
    #: 路径 A 的输入（docs/rebuild/08b）。线上格式 `{"text": "..."}`，见
    #: `jianti_domains.ingestion.service._flatten_text_layer`。`None` 表示这一页没有
    #: 可用的文字层（扫描件/前端未启用路径 A）。
    text_layer: dict[str, Any] | None = None
    #: 路径 A 在这一页做的图片选项几何归组假设（08b §4.4）。线上格式
    #: `{"hints": ["..."]}`，见 `jianti_domains.ingestion.service._flatten_image_hypotheses`。
    image_hypotheses: dict[str, Any] | None = None


class ConfirmPageUploadResult(CamelModel):
    id: UUID
    page_number: int
    width: int
    height: int
    storage_key: str


@router.post(
    "/{document_id}/pages",
    response_model=ConfirmPageUploadResult,
    operation_id="confirmPageUpload",
    summary="确认页面图片上传——承载精确尺寸断言的参考实现，见 jianti_adapters.storage.validation",
)
async def confirm_page_upload(
    document_id: UUID,
    payload: ConfirmPageUploadRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.EXTRACTION_START))],
    session: Annotated[AsyncSession, Depends(get_session)],
    store: Annotated[StoragePort, Depends(storage)],
) -> ConfirmPageUploadResult:
    """06 只交付这一条参考确认路由——它正好承载"实际像素尺寸必须等于客户端声明的宽高"

    这条断言（``question_assets.bbox`` 是百分比，识题时乘回页面像素尺寸；声明尺寸撒谎
    会让整页的裁剪永久错位）。其余资源的确认端点（原卷、裁剪图、变式题图、答题卡照片）
    是资源特定的，留给各自的功能阶段照这个模式各写一条，不在这里长成万能端点。
    """
    parsed = parse_key(payload.key)
    if (
        not isinstance(parsed, DocumentKey)
        or parsed.purpose is not Purpose.PAGE
        or parsed.document_id != document_id
    ):
        raise InvalidStorageKeyError("key 与用途或所属文档不匹配")

    bucket = await authorize_key(session, ctx, parsed, write=True)

    existing = (
        await session.execute(
            select(Page).where(Page.document_id == document_id, Page.page_number == payload.page_number)
        )
    ).scalar_one_or_none()
    if existing is not None:
        # 移植旧系统 lib/page-record.ts 的 PageContentLockedError：该页已有识别结果，
        # 不能用不同图片覆盖；请新建试卷重新上传。
        raise PageContentLockedError()

    _stat, facts = await confirm_uploaded_image(
        store,
        payload.key,
        bucket=bucket,
        purpose=Purpose.PAGE,
        declared_content_type=payload.content_type,
        declared_width=payload.width,
        declared_height=payload.height,
    )

    page = Page(
        tenant_id=ctx.tenant_id,
        document_id=document_id,
        page_number=payload.page_number,
        storage_key=payload.key,
        width=facts.width,
        height=facts.height,
        checksum=payload.checksum,
        text_layer=payload.text_layer,
        image_hypotheses=payload.image_hypotheses,
    )
    session.add(page)
    await session.flush()
    return ConfirmPageUploadResult(
        id=page.id,
        page_number=page.page_number,
        width=page.width,
        height=page.height,
        storage_key=page.storage_key,
    )


class ReviewPageOut(CamelModel):
    id: UUID
    page_number: int
    image_url: str
    width: int
    height: int
    status: str


class DocumentReviewOut(CamelModel):
    document: DocumentOut
    pages: list[ReviewPageOut]
    questions: list[QuestionOut]


@router.get(
    "/{document_id}/review",
    response_model=DocumentReviewOut,
    operation_id="getDocumentReview",
    summary="原卷审核复合视图（契约占位，实现见 10；题图返回预签名 URL，不内联 base64）",
)
async def get_document_review(
    document_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
) -> DocumentReviewOut:
    raise NotImplementedYetError(stage="10")


class DeleteDocumentRequest(CamelModel):
    mode: Literal["with_questions", "source_only"]


class DeleteDocumentResult(CamelModel):
    deleted: bool
    mode: Literal["with_questions", "source_only"]
    questions_retained: bool
    file_delete_failures: int


@router.post(
    "/{document_id}/delete",
    response_model=DeleteDocumentResult,
    operation_id="deleteDocument",
    summary="删除原卷（契约占位，实现见 10；取代旧系统 DELETE /api/documents/{id} 携带 JSON body）",
)
async def delete_document(
    document_id: UUID,
    payload: DeleteDocumentRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
) -> DeleteDocumentResult:
    raise NotImplementedYetError(stage="10")
