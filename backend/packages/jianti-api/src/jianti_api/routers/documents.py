"""``/documents``：原卷、页面、识题任务、审核（本阶段只落地详情查询 + 页面上传确认，

其余见 docs/rebuild/06 §五）。"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import asdict
from datetime import datetime
from typing import Annotated, Any, Final, Literal, NamedTuple
from uuid import UUID

from fastapi import APIRouter, Depends, Header, Query
from pydantic import ConfigDict, Field, model_validator
from sqlalchemy import func, select, tuple_
from sqlalchemy.exc import IntegrityError, NoResultFound
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.attributes import InstrumentedAttribute
from sse_starlette import EventSourceResponse

from jianti_adapters.db.enums import (
    AnswerSource,
    AnswerStatus,
    ContentKind,
    DocumentStatus,
    ExtractionAgreement,
    ExtractionRunStatus,
    ExtractionVariantSource,
    QuestionStatus,
    QuestionType,
    QuestionVisibility,
)
from jianti_adapters.db.models.bank import (
    Question,
    QuestionAsset,
    QuestionExtractionVariant,
    QuestionRegion,
)
from jianti_adapters.db.models.ingestion import (
    Document,
    DocumentJob,
    DocumentSection,
    ExtractionRun,
    Page,
)
from jianti_adapters.db.repository import TenantRepository
from jianti_adapters.db.session import session_scope
from jianti_adapters.ingestion.repository import enqueue_document_extraction
from jianti_adapters.queue.events import ProgressSnapshot
from jianti_adapters.queue.progress import ProgressBus, load_snapshot
from jianti_adapters.storage.validation import confirm_uploaded_image, confirm_uploaded_pdf
from jianti_api.deps import get_session, progress_bus, require, storage, task_queue
from jianti_api.files_acl import authorize_key, sign_download_urls

# 分页信封的 ``Page`` 与本文件顶层 import 的 ORM 模型 ``Page``（jianti_adapters.db.models.
# ingestion）同名——本文件是唯一同时用到两者的路由，给信封这一侧起个别名。别名不影响
# OpenAPI 里的 schema 名（FastAPI 用 ``Page`` 类自己的 ``__name__``，仍是 Page_DocumentListItemOut_）。
from jianti_api.pagination import Page as PageResult
from jianti_api.pagination import PageParams, Pagination, SortKey, parse_sort
from jianti_api.routers.questions import (
    BBox,
    QuestionAssetOut,
    QuestionOption,
    QuestionOut,
    # ``QuestionRegionOut`` 的权威定义在 ``routers/questions.py``：region 的写端点
    # （``PUT /questions/{id}/regions``）与审核复合视图必须是同一个 schema，两个同名模型
    # 会被 FastAPI 一起改写成长名。方向不变——documents 本来就 import questions 的模型。
    QuestionRegionOut,
    TagOut,
    load_document_section,
    load_question_tags,
    question_number_taken,
)
from jianti_api.schemas import CamelModel
from jianti_api.sse import iter_progress_events, parse_last_event_id
from jianti_core.errors import (
    DocumentHasReferencedQuestionsError,
    DuplicateQuestionNumberError,
    InvalidStorageKeyError,
    NotFoundError,
    PageContentLockedError,
    ReviewNotReadyError,
)
from jianti_core.time import now
from jianti_core.types import TenantContext
from jianti_domains.identity.policy import Action
from jianti_domains.ingestion.document_dedup import DocumentDedupDecision, decide_document_dedup
from jianti_domains.ingestion.integrity import (
    DocumentIntegrity,
    IntegrityCode,
    SectionIntegrity,
    build_integrity,
    integrity_failure,
    review_ready,
    section_gaps,
    split_question_numbers,
)
from jianti_domains.ingestion.page_overwrite import (
    PageOverwriteDecision,
    decide_page_overwrite,
)
from jianti_domains.ingestion.review_view import review_sort_key, review_stats
from jianti_domains.ports import StoragePort, TaskQueuePort
from jianti_domains.storage_keys import Bucket, DocumentKey, Purpose, parse_key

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


class DocumentCreateRequest(CamelModel):
    """``POST /documents`` 的请求体——docs/rebuild/10 §1.3 第 2 步。

    浏览器先用 pdf.js 打开 PDF 拿到 ``pageCount`` 与 SHA-256，再把这两样连同展示名与
    教育元数据一起提交；原卷字节本身走 ``POST /files/upload-url`` 的 ``original`` 票据
    直传 MinIO，**不经过这里**。``extra="forbid"``：客户端永远不提供 ``originalKey``/
    ``status``/``id`` 这类服务端字段，多传一个就是 422，不给"覆盖服务端决策"留缝。
    """

    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1)
    #: pdf.js 的 ``numPages``。至少 1——0 页的 PDF 不是合法输入；11 阶段为变式题建合成的
    #: ``page_count=0`` 文档走的是直接写库，不经过这条端点。
    page_count: int = Field(ge=1)
    checksum: str = Field(min_length=1)
    subject: str | None = None
    grade: str | None = None
    source_year: int | None = None
    source_exam_type: str | None = None
    source_region: str | None = None
    source_textbook: str | None = None
    source_school: str | None = None


class DocumentCreateResult(CamelModel):
    document_id: UUID
    #: ``True`` = 命中既有文档，客户端应立即跳过后续上传步骤（docs/rebuild/10 §1.3）。
    dedup: bool
    status: DocumentStatus


async def _find_non_failed_by_checksum(
    session: AsyncSession, tenant_id: UUID, checksum: str
) -> Document | None:
    """去重候选查询：``tenant_id + checksum + status != 'failed'``，最新的一行。

    ``status != 'failed'`` 是 ``decide_document_dedup`` 文档字符串里那条裁定谓词的字面
    实现——被 ``source_only`` 移除过来源的文档（行还在，``original_key`` 为空）**仍然**
    参与去重，因为它没有任何东西可以让这个谓词把它排除掉。排序只是为了在同 checksum 有
    多行（一次 failed + 一次成功重传）时结果稳定，不是业务规则。
    """
    stmt = (
        select(Document)
        .where(
            Document.tenant_id == tenant_id,
            Document.checksum == checksum,
            Document.status != DocumentStatus.FAILED,
        )
        .order_by(Document.created_at.desc(), Document.id.asc())
        .limit(1)
    )
    return (await session.execute(stmt)).scalar_one_or_none()


@router.post(
    "",
    response_model=DocumentCreateResult,
    status_code=200,
    operation_id="createDocument",
    summary="注册原卷（按租户 + checksum 去重）",
)
async def create_document(
    payload: DocumentCreateRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.DOCUMENT_UPLOAD))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> DocumentCreateResult:
    existing = await _find_non_failed_by_checksum(session, ctx.tenant_id, payload.checksum)
    if existing is not None and decide_document_dedup(existing.status) is DocumentDedupDecision.REUSE:
        return DocumentCreateResult(document_id=existing.id, dedup=True, status=existing.status)

    document = Document(
        tenant_id=ctx.tenant_id,
        name=payload.name,
        mime_type="application/pdf",
        page_count=payload.page_count,
        checksum=payload.checksum,
        subject=payload.subject,
        grade=payload.grade,
        source_year=payload.source_year,
        source_exam_type=payload.source_exam_type,
        source_region=payload.source_region,
        source_textbook=payload.source_textbook,
        source_school=payload.source_school,
    )
    # INSERT-then-catch，与 ``jianti_adapters.ingestion.repository._insert_if_absent`` 同一
    # 模式（理由见那条 docstring）：上面的查重是"先查再插"，两个并发的同 checksum 请求可以
    # 双双读到"不存在"、然后都走到 INSERT——正是 `WHERE status <> 'failed'` 那条部分唯一索引
    # （迁移 0007 的 ``ix_documents_tenant_id_checksum``）要拦下的窗口。这里不改成"直接插、
    # 冲突即复用"的单语句形状，是因为上面的查重让常见路径只需一次往返、并且能原样返回既有
    # 行的 ``status``（``decide_document_dedup`` 的输入），保留它、由数据库的唯一约束兜住
    # 剩下那个竞态窗口即可。抢输的 INSERT 撞 ``IntegrityError`` → 回查已经落库的那一行 →
    # 当成 dedup 命中返回。
    #
    # 用 ``begin_nested()``（SAVEPOINT）包住这次 INSERT 是必需的，不是风格选择：PostgreSQL
    # 在一条语句失败后会把整个事务标记为已中止，后续任何语句（**包括这条回查**）都会先炸
    # ``InFailedSqlTransactionError``——捕获异常本身不够，必须让这次失败的 INSERT 待在一个
    # 能单独回滚的 SAVEPOINT 里，session 剩下的部分才可用。这也是这个模式能在 ``tests/api``
    # 的内存 SQLite 上原样编译、原样工作的原因（同 ``_insert_if_absent`` 的注记）。
    #
    # 回查为空才原样抛出：说明撞的不是这条去重索引（或对方在我们回查前又撤了），是一个我们
    # 没理解的 IntegrityError，不能吞成一个假的 dedup 命中。
    nested = await session.begin_nested()
    session.add(document)
    try:
        await session.flush()
    except IntegrityError:
        await nested.rollback()
        existing = await _find_non_failed_by_checksum(session, ctx.tenant_id, payload.checksum)
        if existing is None:
            raise
        return DocumentCreateResult(document_id=existing.id, dedup=True, status=existing.status)
    await nested.commit()
    return DocumentCreateResult(document_id=document.id, dedup=False, status=document.status)


class DocumentListItemOut(CamelModel):
    """``GET /documents`` 的列表项——刻意只有六个字段。

    它存在的理由是上传工作台的 ``QueueView``：页面刷新后要展示"仍在处理中的已上传文档"，
    只需要够画一行 + 恢复轮询/SSE 的最小集合，不需要 ``DocumentOut`` 的全套元数据与错误串。
    """

    id: UUID
    name: str
    status: DocumentStatus
    page_count: int
    created_at: datetime
    content_kind: ContentKind | None


class DocumentListParams(PageParams):
    """``GET /documents`` 的全部 query 参数都留在这一个模型里——见 ``pagination.py``

    的模块文档字符串：FastAPI 只在 query 依赖模型是唯一 query 字段时才展开成独立参数，
    另加裸 query 参数会得到一个要求传整个 JSON 对象的诡异 422。
    """

    status: DocumentStatus | None = None
    subject: str | None = None
    grade: str | None = None


_DOCUMENT_SORT_COLUMNS: dict[str, InstrumentedAttribute[Any]] = {
    "createdAt": Document.created_at,
    "name": Document.name,
    "id": Document.id,
}
_DOCUMENT_SORT_ALLOWED = frozenset(_DOCUMENT_SORT_COLUMNS) - {"id"}  # id 由 parse_sort 自动追加


@router.get(
    "",
    response_model=PageResult[DocumentListItemOut],
    operation_id="listDocuments",
    summary="原卷列表（上传工作台刷新后仍在处理中的文档）",
)
async def list_documents(
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
    session: Annotated[AsyncSession, Depends(get_session)],
    params: Annotated[DocumentListParams, Query()],
) -> PageResult[DocumentListItemOut]:
    """鉴权沿用 ``GET /documents/{id}`` 在本路由里已有的读侧先例（``QUESTION_APPROVE``），

    不为一个新列表端点另立一套读权限；分页/排序/超限 422 全部复用 ``PageParams`` 与
    ``parse_sort``，与 ``GET /questions`` 逐字一致（超限一律 422，不静默截断）。
    """
    sort_keys = parse_sort(
        params.sort,
        allowed=_DOCUMENT_SORT_ALLOWED,
        default=(SortKey(field="createdAt", descending=True),),
    )

    filters = [Document.tenant_id == ctx.tenant_id]
    if params.status is not None:
        filters.append(Document.status == params.status)
    if params.subject is not None:
        filters.append(Document.subject == params.subject)
    if params.grade is not None:
        filters.append(Document.grade == params.grade)

    total = (
        await session.execute(select(func.count()).select_from(Document).where(*filters))
    ).scalar_one()

    stmt = select(Document).where(*filters)
    for key in sort_keys:
        column = _DOCUMENT_SORT_COLUMNS[key.field]
        stmt = stmt.order_by(column.desc() if key.descending else column.asc())
    stmt = stmt.offset((params.page - 1) * params.page_size).limit(params.page_size)
    rows = (await session.execute(stmt)).scalars().all()

    return PageResult[DocumentListItemOut](
        items=[DocumentListItemOut.model_validate(row) for row in rows],
        pagination=Pagination.build(params, total=total),
    )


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


# ── 分节：查看 + 局部编辑（docs/rebuild/10 §2.4c，实施计划 §1.2） ────────────────────
#
# 分节只由识别过程（08b 的 ensure_sections）创建——本模块刻意**不提供**新建分节端点，
# 与实施计划 §1.2 一致。


class DocumentSectionOut(CamelModel):
    """审核台左侧列表分组用的分节投影。

    ``missing_numbers`` 是**服务端算好的**节内缺号（决策 18：提示而非阻断）——绝不交给
    客户端重算，避免两处算法漂移。值来自 ``jianti_domains.ingestion.integrity.section_gaps()``。
    """

    id: UUID
    ordinal: int
    label: str
    subject: str | None
    is_question_section: bool
    page_from: int | None
    page_to: int | None
    missing_numbers: list[int]


async def _load_section_integrities(
    session: AsyncSession,
    ctx: TenantContext,
    document_id: UUID,
    sections: Sequence[DocumentSection],
) -> list[SectionIntegrity]:
    """把分节行 + 每节的题号事实组装成 ``SectionIntegrity``（``build_integrity`` 的输入）。

    为什么不用 ``SqlExtractionRepository.load_integrity()``：那个方法读的是
    ``document_integrity`` / ``document_section_integrity`` 两个**只存在于 PostgreSQL 的
    视图**（``LATERAL``/``array_agg``/正则 cast，迁移 0002 手写），而且它自己不返回
    ``subject``/``page_from``/``page_to`` 三个本文件必须给出的字段。这里改为用 ORM 读分节行、
    对整份文档的题号做一次 ``(section_id, number)`` 查询（1 条 SQL，不是每节 1 条），再构造
    领域层同样的 ``SectionIntegrity`` 值对象。

    切分规则只有 ``split_question_numbers()`` 一处（视图侧是 ``~ '^[1-9][0-9]*$'`` 正则，
    两边同源）。``/sections`` 与 ``/review`` 共用本函数取数；``/review`` 还要把它的返回值
    连同页码事实一起交给 ``build_integrity()``，所以 ``DocumentIntegrity`` 的拼装不在这里。
    """
    section_ids = [section.id for section in sections]
    numbers_by_section: dict[UUID, list[str]] = {}
    if section_ids:
        number_rows = (
            await session.execute(
                select(Question.section_id, Question.number).where(
                    Question.tenant_id == ctx.tenant_id,
                    Question.document_id == document_id,
                    Question.section_id.in_(section_ids),
                )
            )
        ).all()
        for section_id, number in number_rows:
            numbers_by_section.setdefault(section_id, []).append(number)

    integrities: list[SectionIntegrity] = []
    for section in sections:
        valid, invalid = split_question_numbers(numbers_by_section.get(section.id, []))
        integrities.append(
            SectionIntegrity(
                section_id=section.id,
                ordinal=section.ordinal,
                label=section.label,
                is_question_section=section.is_question_section,
                numbers=valid,
                invalid_numbers=invalid,
            )
        )
    return integrities


async def _build_section_outputs(
    session: AsyncSession,
    ctx: TenantContext,
    document: Document,
    sections: Sequence[DocumentSection],
) -> list[DocumentSectionOut]:
    """把分节行 + 每节的题号事实组装成 ``DocumentSectionOut``（含缺号）。

    缺号算法仍然只有 ``section_gaps()`` 一处，这里只是通过 ``build_integrity()``（与
    ``/review`` 端点**同一处组装**）喂给它数据，不再就地拼一个 ``DocumentIntegrity``。
    """
    integrities = await _load_section_integrities(session, ctx, document.id, sections)
    gaps = section_gaps(
        build_integrity(
            document_id=document.id,
            tenant_id=ctx.tenant_id,
            page_count=document.page_count,
            sections=integrities,
        )
    )
    return [
        DocumentSectionOut(
            id=section.id,
            ordinal=section.ordinal,
            label=section.label,
            subject=section.subject,
            is_question_section=section.is_question_section,
            page_from=section.page_from,
            page_to=section.page_to,
            missing_numbers=gaps.get(section.id, []),
        )
        for section in sections
    ]


@router.get(
    "/{document_id}/sections",
    response_model=list[DocumentSectionOut],
    operation_id="listDocumentSections",
    summary="原卷分节（含服务端算好的节内缺号提示）",
)
async def list_document_sections(
    document_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> list[DocumentSectionOut]:
    document = await _get_document_or_404(session, ctx, document_id)
    sections = (
        (
            await session.execute(
                select(DocumentSection)
                .where(
                    DocumentSection.document_id == document_id,
                    DocumentSection.tenant_id == ctx.tenant_id,
                )
                .order_by(DocumentSection.ordinal, DocumentSection.id)
            )
        )
        .scalars()
        .all()
    )
    return await _build_section_outputs(session, ctx, document, sections)


#: 分节的 NOT NULL 列——显式 ``null`` 由校验器 422 拒绝，只有 ``subject`` 可空（显式 null
#: 即清空该节的学科）。理由同题目 PATCH：缺失 = 不动，null 写 NOT NULL 列会炸成 500。
_NON_NULLABLE_SECTION_PATCH_FIELDS: Final = ("label", "is_question_section")


class DocumentSectionPatchRequest(CamelModel):
    """``PATCH /documents/{id}/sections/{section_id}`` 的请求体。

    只暴露 ``label``/``subject``/``is_question_section`` 三个字段——docs/rebuild/10 §2.4c
    明确的可编辑面，``ordinal``（识别过程生成，改了会撞 ``UNIQUE(document_id, ordinal)``）
    与页码范围不在其中。
    """

    model_config = ConfigDict(extra="forbid")
    label: str | None = None
    subject: str | None = None
    is_question_section: bool | None = None

    @model_validator(mode="after")
    def _reject_explicit_nulls(self) -> DocumentSectionPatchRequest:
        nulls = sorted(
            name
            for name in _NON_NULLABLE_SECTION_PATCH_FIELDS
            if name in self.model_fields_set and getattr(self, name) is None
        )
        if nulls:
            raise ValueError(f"这些字段不允许为 null：{', '.join(nulls)}")
        return self


@router.patch(
    "/{document_id}/sections/{section_id}",
    response_model=DocumentSectionOut,
    operation_id="patchDocumentSection",
    summary="编辑分节（label/subject/isQuestionSection 局部更新）",
)
async def patch_document_section(
    document_id: UUID,
    section_id: UUID,
    payload: DocumentSectionPatchRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> DocumentSectionOut:
    """分节必须同时属于这份文档与当前租户，否则 404（不是 403）——与全系统跨租户规则一致。

    刻意**不**在服务端拦截"把仍有题目的节标记为非题目节"：计划 §3.6 把这条交给客户端
    （该节还有题目时禁用开关），本任务不添加计划外的行为。见任务报告。

    后端也**不**校验"非题目节下不能有题"——那会引入一个计划没要求的写入约束。
    """
    document = await _get_document_or_404(session, ctx, document_id)
    section = (
        await session.execute(
            select(DocumentSection).where(
                DocumentSection.id == section_id,
                DocumentSection.document_id == document_id,
                DocumentSection.tenant_id == ctx.tenant_id,
            )
        )
    ).scalar_one_or_none()
    if section is None:
        raise NotFoundError()

    for field, value in payload.model_dump(exclude_unset=True).items():
        setattr(section, field, value)
    await session.flush()

    outputs = await _build_section_outputs(session, ctx, document, [section])
    return outputs[0]


# ── 手动补题：在题号空缺处插入一道题（docs/rebuild/10 §1.2，验收清单「可手动补题」） ──


class ManualQuestionCreateRequest(CamelModel):
    """``POST /documents/{id}/questions`` 的请求体。

    ``answer``/``analysis``/``options``/``score`` 是"顺手能给就给"的可选项——手动补题通常
    只是把识别漏掉的题干框出来，答案多是空的（那时 ``answerStatus`` 落 ``missing``）。
    """

    model_config = ConfigDict(extra="forbid")
    section_id: UUID
    number: str
    type: QuestionType
    stem: str
    page_number: int = Field(ge=1)
    bbox: BBox
    answer: str = ""
    analysis: str = ""
    options: list[QuestionOption] | None = None
    score: float = 0.0


@router.post(
    "/{document_id}/questions",
    response_model=QuestionOut,
    status_code=201,
    operation_id="createDocumentQuestion",
    summary="在题号空缺处手动插入一道题（默认 pending + 需人工复核）",
)
async def create_document_question(
    document_id: UUID,
    payload: ManualQuestionCreateRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> QuestionOut:
    """手动补题——docs/rebuild/10 §1.2、验收清单「可手动补题（在题号空缺处插入）」。

    冻结的默认值（brief 裁定）：

    - ``status = pending``、``needs_human_review = true``——人工补进去的题同样要经过审核，
      不能因为"是老师手填的"就跳过复核。
    - ``answer_status``：与 ``review.decide_review()`` 对答案的判定**逐字一致**——空/纯空白
      的答案落 ``missing``，否则 ``present``（决策 21）。
    - ``visibility`` 用模型默认值（``QuestionVisibility.PRIVATE``）。
    - ``confidence = 0``：手动插入没有模型置信度可言，0 比任何编造的数值诚实。

    题号唯一性：``(document_id, section_id, number)`` 冲突一律 409
    ``duplicate_question_number``——先查后插给出干净的冲突，再用 SAVEPOINT + ``IntegrityError``
    回查兜住并发窗口（同 ``create_document`` 的 INSERT-then-catch）。
    """
    await _get_document_or_404(session, ctx, document_id)

    section = await load_document_section(
        session, ctx, section_id=payload.section_id, document_id=document_id
    )
    if section is None:
        raise NotFoundError()

    if await question_number_taken(
        session,
        tenant_id=ctx.tenant_id,
        document_id=document_id,
        section_id=payload.section_id,
        number=payload.number,
    ):
        raise DuplicateQuestionNumberError()

    question = Question(
        tenant_id=ctx.tenant_id,
        document_id=document_id,
        section_id=payload.section_id,
        number=payload.number,
        type=payload.type,
        stem=payload.stem,
        options=(
            None
            if payload.options is None
            else [option.model_dump(by_alias=True) for option in payload.options]
        ),
        answer=payload.answer,
        analysis=payload.analysis,
        answer_status=(
            AnswerStatus.MISSING if not payload.answer.strip() else AnswerStatus.PRESENT
        ),
        page_number=payload.page_number,
        bbox=payload.bbox.model_dump(by_alias=True),
        status=QuestionStatus.PENDING,
        needs_human_review=True,
        score=payload.score,
        confidence=0.0,
        visibility=QuestionVisibility.PRIVATE,
    )
    nested = await session.begin_nested()
    session.add(question)
    try:
        await session.flush()
    except IntegrityError:
        await nested.rollback()
        if await question_number_taken(
            session,
            tenant_id=ctx.tenant_id,
            document_id=document_id,
            section_id=payload.section_id,
            number=payload.number,
        ):
            raise DuplicateQuestionNumberError() from None
        raise
    await nested.commit()

    # 新插入的题没有任何标签，``QuestionOut`` 的默认空列表即是正确形状。
    return QuestionOut.model_validate(question)


class ConfirmOriginalUploadRequest(CamelModel):
    """``POST /documents/{id}/confirm-upload`` 的请求体。

    ``key`` 是上传票据签发时服务端拼出的 ``documents/{id}/original/source.pdf``
    （``jianti_domains.storage_keys.original_key``），客户端原样带回来——不是自己构造的，
    也不是"声明"给服务端一个新 key。服务端只把它解析、校验归属、核对对象真的落地。
    """

    model_config = ConfigDict(extra="forbid")
    key: str


class ConfirmOriginalUploadResult(CamelModel):
    document_id: UUID
    #: **刻意不在这里变状态**——状态迁移归队列/入库流程所有（``POST /documents/{id}/queue``
    #: 与 ``POST /documents/{id}/approve``）。这条端点只做一件事：确认原卷 PDF 真的在
    #: 存储里、真的是 PDF，然后写 ``original_key``。返回当前 status 只是给客户端一个回执。
    status: DocumentStatus


@router.post(
    "/{document_id}/confirm-upload",
    response_model=ConfirmOriginalUploadResult,
    operation_id="confirmDocumentUpload",
    summary="确认原卷 PDF 已落地（文件头魔数校验，写入 originalKey）",
)
async def confirm_document_upload(
    document_id: UUID,
    payload: ConfirmOriginalUploadRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.DOCUMENT_UPLOAD))],
    session: Annotated[AsyncSession, Depends(get_session)],
    store: Annotated[StoragePort, Depends(storage)],
) -> ConfirmOriginalUploadResult:
    """``confirmPageUpload`` 的原卷版，两处刻意的差异：

    1. 不做像素尺寸断言（PDF 没有像素尺寸这条校验面）——改断言文件头 5 字节是 ``%PDF-``
       （``jianti_adapters.storage.validation.confirm_uploaded_pdf``，只读文件头，服务端
       刻意不做更深的 PDF 解析，与旧系统一致）。
    2. 写 ``document.original_key`` 而不是插入一行 ``pages``。

    校验失败（尺寸超限/非 PDF/对象不存在）时 ``confirm_uploaded_pdf`` 会先尽力删除对象再
    抛，与页面上传同款——拒绝的上传不留孤儿对象。
    """
    document = await _get_document_or_404(session, ctx, document_id)

    parsed = parse_key(payload.key)
    if (
        not isinstance(parsed, DocumentKey)
        or parsed.purpose is not Purpose.ORIGINAL
        or parsed.document_id != document_id
    ):
        raise InvalidStorageKeyError("key 与用途或所属文档不匹配")

    # 归属行再确认一次（跨租户 404 / 来源已移除 409），桶从这次读取推出来——与 pages 确认同一形状。
    bucket = await authorize_key(session, ctx, parsed, write=True)
    await confirm_uploaded_pdf(store, payload.key, bucket=bucket)

    # ORM 行已经 attach 在这个事务的 session 上，直接赋值即可，unit-of-work 会写出 UPDATE。
    document.original_key = payload.key
    await session.flush()
    return ConfirmOriginalUploadResult(document_id=document.id, status=document.status)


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


async def _page_has_downstream_data(
    session: AsyncSession, *, document_id: UUID, page: Page
) -> bool:
    """该页是否已有下游数据——``docs/rebuild/10`` §三 / 实施计划 §1.3 的三个存在性检查。

    三条谓词逐字移植旧实现 ``lib/page-record.ts:29-34``：

    - ``extraction_runs`` 用 ``document_id + page_number + status = 'complete'``，**不是**
      ``page_id``。这是旧实现的原始谓词，也是唯一走索引的写法——``document_id`` 是
      ``ix_extraction_runs_document_id_created_at`` 的前导列，而 ``extraction_runs.page_id``
      **没有**索引，用它就是一次全表扫描。``page_id`` 还带 ``ON DELETE SET NULL``，比
      ``(document_id, page_number)`` 这个业务键更易失（页行被删后它自会变 NULL）。
    - ``question_regions`` / ``question_assets`` 用 ``page_id``——它们指向页的引用只有
      这一条路。``question_regions.page_id`` 有 ``ix_question_regions_page_id`` 支撑；
      ``question_assets.page_id`` 目前没有独立索引（实施计划 §1.4 明确本阶段不加 schema
      改动），它的存在性查询只在页面确认这条低频路径上跑，可接受。

    三次都是 ``LIMIT 1`` 的存在性查询，命中第一条就短路返回，不取整行。
    """
    run_exists = (
        await session.execute(
            select(ExtractionRun.id)
            .where(
                ExtractionRun.document_id == document_id,
                ExtractionRun.page_number == page.page_number,
                ExtractionRun.status == ExtractionRunStatus.COMPLETE,
            )
            .limit(1)
        )
    ).first()
    if run_exists is not None:
        return True

    region_exists = (
        await session.execute(select(QuestionRegion.id).where(QuestionRegion.page_id == page.id).limit(1))
    ).first()
    if region_exists is not None:
        return True

    asset_exists = (
        await session.execute(select(QuestionAsset.id).where(QuestionAsset.page_id == page.id).limit(1))
    ).first()
    return asset_exists is not None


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

    本页已有页面行时，走向由纯函数 ``decide_page_overwrite`` 决定（实施计划 §1.3）：

    - ``NOOP``（checksum 相同且有值）——原样返回已有页面，**不写任何东西**，也不做尺寸
      断言；断网重试因此幂等。
    - ``OVERWRITE``（checksum 不同/无法比较，且无下游数据）——删旧行、插新行（下游外键
      都是 ``SET NULL``，此场景下没有下游行，删旧是空操作级联）。
    - ``LOCKED``（有下游数据）——抛 ``page_content_locked``，文案带页码（规格 §三）。
      该判定放在尺寸断言**之前**，即"尽早失败"：一页一旦有识别结果，就不该为它解码一张
      注定被拒的图。

    ``LOCKED`` 时被拒绝的这张上传对象**不在这里删除**——与周围代码一致：本端点原本的
    "已有页面行即 409"分支、以及同文件的 ``confirm_document_upload``（key 不匹配 /
    ``authorize_key`` 失败）都是直接抛、不删对象；``confirm_uploaded_image`` 的删除只针对
    **对象本身校验失败**（非图片/尺寸不符）那类"这张图是坏的"的拒绝，而这里的对象本身没
    问题，问题在页面状态。真正成为孤儿的对象（checksum 不同时它的 key 与既有页不同）由
    ``jianti-admin gc-objects`` 的 mark-sweep 回收。刻意不做删除还有一条硬理由：checksum
    相同时 ``page_key`` 会算出**同一个 key**——那正是既有页正在使用的对象，删掉它等于毁掉
    那个页面图。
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

    # 没有既存行就谈不上"引用该页的下游数据"——三个存在性检查只在存在页面行时才做。
    has_downstream_data = existing is not None and await _page_has_downstream_data(
        session, document_id=document_id, page=existing
    )
    decision = decide_page_overwrite(
        existing_checksum=existing.checksum if existing is not None else None,
        new_checksum=payload.checksum,
        has_downstream_data=has_downstream_data,
    )

    if decision is PageOverwriteDecision.LOCKED:
        # 移植旧系统 lib/page-record.ts 的 PageContentLockedError，文案补上页码（规格 §三）：
        # 第 N 页已有识别结果，不能用不同图片覆盖；请新建试卷重新上传。
        raise PageContentLockedError(
            f"第 {payload.page_number} 页已有识别结果，不能用不同图片覆盖；请新建试卷重新上传"
        )

    if decision is PageOverwriteDecision.NOOP:
        # 纯函数只在 existing_checksum is not None 时给出 NOOP，因此这里 existing 必非空。
        assert existing is not None  # noqa: S101 —— 缩小类型，不是运行时校验
        return ConfirmPageUploadResult(
            id=existing.id,
            page_number=existing.page_number,
            width=existing.width,
            height=existing.height,
            storage_key=existing.storage_key,
        )

    _stat, facts = await confirm_uploaded_image(
        store,
        payload.key,
        bucket=bucket,
        purpose=Purpose.PAGE,
        declared_content_type=payload.content_type,
        declared_width=payload.width,
        declared_height=payload.height,
    )

    # 先删旧行并 flush，再插新行：pages 上有 UNIQUE(document_id, page_number)，两条写入若
    # 落在同一次 flush 里，谁先谁后由 unit-of-work 决定，不能依赖它保证新 INSERT 不与旧行
    # 撞唯一约束。显式 flush 把顺序钉死。
    if existing is not None:
        await session.delete(existing)
        await session.flush()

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


# ── 审核复合视图 GET /documents/{id}/review（docs/rebuild/10 §2.4b、实施计划 §1.5） ──
#
# 纯组装，不产生新的业务判定：reviewReady / integrityFailure / sectionWarnings 全部来自
# jianti_domains.ingestion.integrity（与 /sections 端点**同一处** build_integrity），题序与
# 状态条统计来自 jianti_domains.ingestion.review_view 的纯函数。本文件只负责取数与投影。


class ReviewPageOut(CamelModel):
    id: UUID
    page_number: int
    width: int
    height: int
    status: str
    #: 现场签发的下载 URL。页面图与资产图在**一次** ``sign_download_urls`` 里签发（见端点
    #: docstring）——不是每个 key 一次 await。``Page.storage_key`` 是 NOT NULL，所以恒有值。
    image_url: str


class QuestionDiffField(CamelModel):
    """双路差异的一行。

    ``question_extraction_variants.field_diff`` 里存的**就是 camelCase** 的
    ``{"field","textValue","visionValue","similarity"}``（写入端见
    ``jianti_domains.ingestion.service``），所以这里的字段名用 snake_case + ``CamelModel``
    的别名，库里取出来的 dict 可以直接 ``model_validate``。
    ``textValue``/``visionValue`` 的类型随字段而变（字符串、数字、选项数组），因此是 ``Any``；
    ``similarity`` 只在可比字段上有值（选项列表这种做不了相似度的为 ``null``）。
    """

    field: str
    text_value: Any | None = None
    vision_value: Any | None = None
    similarity: float | None = None


class QuestionReviewOut(QuestionOut):
    """审核台里的一题：``QuestionOut`` + 双路一致性事实 + 图资产 + 分段框选。

    ``agreement``/``fieldDiff``/``answerSource`` 三者同源，都取自该题那一条「管道记录的
    variant 行」；没有 variant 行（人工补题、未种 variant 的旧数据）时分别是 ``null``/空列表
    ——这**不是**``vision_single``（那是管道明确报告"整份文档降级单路"的结论）。
    """

    agreement: ExtractionAgreement | None = None
    field_diff: list[QuestionDiffField] = Field(default_factory=list)
    answer_source: AnswerSource | None = None
    assets: list[QuestionAssetOut] = Field(default_factory=list)
    regions: list[QuestionRegionOut] = Field(default_factory=list)


class DocumentSectionReviewOut(CamelModel):
    """审核台左侧列表的一组：分节元数据 + 该节内已排好序的题目。"""

    id: UUID
    ordinal: int
    label: str
    subject: str | None
    is_question_section: bool
    page_from: int | None
    page_to: int | None
    missing_numbers: list[int]
    questions: list[QuestionReviewOut]


class IntegrityFailureOut(CamelModel):
    """``reviewReady=false`` 时排第一位的阻断原因（优先级链见 ``integrity_failure()``）。"""

    code: IntegrityCode
    numbers: list[int | str]


class SectionGapOut(CamelModel):
    """节内缺号提示（决策 18：只提示，不阻断 ``reviewReady``）。"""

    section_id: UUID | None
    missing_numbers: list[int]


class DocumentReviewStats(CamelModel):
    """审核台顶部状态条的数字（docs/rebuild/10 §2.4b 的 ``68 题 · 自动入库 44 · 待审 24``）。

    字段与 ``jianti_domains.ingestion.review_view.ReviewStats`` 一一对应，由 ``asdict()`` 直转。
    """

    question_count: int
    auto_ingest_count: int
    pending_count: int
    conflict_count: int
    vision_only_count: int
    text_only_count: int
    vision_single_count: int


class DocumentReviewOut(CamelModel):
    document: DocumentOut
    pages: list[ReviewPageOut]
    sections: list[DocumentSectionReviewOut]
    review_ready: bool
    integrity_failure: IntegrityFailureOut | None
    section_warnings: list[SectionGapOut]
    stats: DocumentReviewStats


class _VariantFacts(NamedTuple):
    """一道题那条「管道记录的 variant 行」上与本端点相关的三个字段。"""

    agreement: ExtractionAgreement | None
    field_diff: list[dict[str, Any]]
    answer_source: AnswerSource | None


async def _load_agreement_facts(
    session: AsyncSession, ctx: TenantContext, question_ids: Sequence[UUID]
) -> dict[UUID, _VariantFacts]:
    """按题取「管道记录的那条 variant 行」的一致性事实。

    **为什么任取一条都对**：``jianti_adapters.ingestion.repository`` 写两条 variant 行
    （``source=vision`` / ``source=text``）时，``agreement``/``field_diff``/``answer_source``
    传的是**同一份**值——比较结论不专属于某一条路径。这里取 ``vision`` 优先、``text`` 兜底：
    vision 行是管道的主路径行，凡由管道产出的题（含 ``vision_single``）一定有它；text 行只在
    路径 A 真有 payload 时才存在（如 ``text_only``）。

    没有 variant 行的题**不出现**在返回的字典里——调用方按「缺失 = 没有双路信息」处理
    （``agreement=None``），这正是 ``review_view`` 里那个 ``None`` 档。
    """
    if not question_ids:
        return {}
    rows = (
        await session.execute(
            select(
                QuestionExtractionVariant.question_id,
                QuestionExtractionVariant.source,
                QuestionExtractionVariant.agreement,
                QuestionExtractionVariant.field_diff,
                QuestionExtractionVariant.answer_source,
            ).where(
                QuestionExtractionVariant.tenant_id == ctx.tenant_id,
                QuestionExtractionVariant.question_id.in_(list(question_ids)),
            )
        )
    ).all()
    by_question: dict[UUID, dict[ExtractionVariantSource, _VariantFacts]] = {}
    for question_id, source, agreement, field_diff, answer_source in rows:
        by_question.setdefault(question_id, {})[source] = _VariantFacts(
            agreement=agreement,
            field_diff=list(field_diff or []),
            answer_source=answer_source,
        )
    return {
        question_id: sources.get(ExtractionVariantSource.VISION)
        or sources[ExtractionVariantSource.TEXT]
        for question_id, sources in by_question.items()
    }


def _agreement_of(
    facts_by_question: Mapping[UUID, _VariantFacts], question_id: UUID
) -> ExtractionAgreement | None:
    """该题的一致性等级；没有 variant 行 → ``None``（排在降级之后、自动入库之前）。"""
    facts = facts_by_question.get(question_id)
    return None if facts is None else facts.agreement


async def _load_questions_assets(
    session: AsyncSession, ctx: TenantContext, question_ids: Sequence[UUID]
) -> list[QuestionAsset]:
    """这批题的全部图片资产，按 R3 的稳定序（``position, created_at, id``）。"""
    if not question_ids:
        return []
    return list(
        (
            await session.execute(
                select(QuestionAsset)
                .where(
                    QuestionAsset.tenant_id == ctx.tenant_id,
                    QuestionAsset.question_id.in_(list(question_ids)),
                )
                .order_by(QuestionAsset.position, QuestionAsset.created_at, QuestionAsset.id)
            )
        )
        .scalars()
        .all()
    )


async def _load_questions_regions(
    session: AsyncSession, ctx: TenantContext, question_ids: Sequence[UUID]
) -> list[QuestionRegion]:
    """这批题的跨页分段框选，按 ``position, page_number, id`` 稳定序。"""
    if not question_ids:
        return []
    return list(
        (
            await session.execute(
                select(QuestionRegion)
                .where(
                    QuestionRegion.tenant_id == ctx.tenant_id,
                    QuestionRegion.question_id.in_(list(question_ids)),
                )
                .order_by(QuestionRegion.position, QuestionRegion.page_number, QuestionRegion.id)
            )
        )
        .scalars()
        .all()
    )


async def _load_complete_page_numbers(
    session: AsyncSession, ctx: TenantContext, document_id: UUID
) -> list[int]:
    """``extraction_runs`` 中 ``status='complete'`` 的页码集合（去重）。

    与 ``SqlExtractionRepository.load_integrity()`` 读视图时那一列的语义逐字一致——它是
    ``incomplete_page_numbers`` 的对照面：有页面行、但没有一条跑完的识别 run，该页就是
    「未完成」。api 层测试跑 SQLite、PostgreSQL 视图不可用，所以这里用 ORM 复刻同一查询。
    """
    rows = (
        await session.execute(
            select(ExtractionRun.page_number)
            .where(
                ExtractionRun.tenant_id == ctx.tenant_id,
                ExtractionRun.document_id == document_id,
                ExtractionRun.status == ExtractionRunStatus.COMPLETE,
                ExtractionRun.page_number.is_not(None),
            )
            .distinct()
        )
    ).scalars()
    return [page_number for page_number in rows if page_number is not None]


def _require_signed(urls: Sequence[str | None]) -> list[str]:
    """类型收窄：页面图的 ``storage_key`` 是 NOT NULL 列，签名结果不可能是 ``None``。

    万一真出现 ``None``（不该发生），下面 ``zip(..., strict=True)`` 会因长度不符抛
    ``ValueError``——比静默给前端一条空 URL 更早暴露。
    """
    return [url for url in urls if url is not None]


def _question_review_out(
    question: Question,
    *,
    tags: list[TagOut],
    facts: _VariantFacts | None,
    assets: list[QuestionAssetOut],
    regions: list[QuestionRegionOut],
) -> QuestionReviewOut:
    """``QuestionReviewOut.model_validate`` + 注入标签/双路事实/资产/框选。

    ``model_copy(update=...)`` 不重跑校验，注入的每一项都已是该字段的声明类型（``TagOut`` /
    ``QuestionDiffField`` / ``QuestionAssetOut`` / ``QuestionRegionOut`` 实例）。
    """
    return QuestionReviewOut.model_validate(question).model_copy(
        update={
            "tags": tags,
            "agreement": None if facts is None else facts.agreement,
            "field_diff": []
            if facts is None
            else [QuestionDiffField.model_validate(row) for row in facts.field_diff],
            "answer_source": None if facts is None else facts.answer_source,
            "assets": assets,
            "regions": regions,
        }
    )


@router.get(
    "/{document_id}/review",
    response_model=DocumentReviewOut,
    operation_id="getDocumentReview",
    summary="原卷审核复合视图（分节题目 + 双路一致性 + 就绪状态条，题图返回预签名 URL）",
)
async def get_document_review(
    document_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
    session: Annotated[AsyncSession, Depends(get_session)],
    store: Annotated[StoragePort, Depends(storage)],
) -> DocumentReviewOut:
    """一次取齐审核台需要的全部东西——旧系统这一屏由 Server Component 直连数据库、跨 6 张表

    拼出来（docs/rebuild/06 第五节点名的复合端点），没有任何 HTTP 端点。

    **未就绪不是错误**：``reviewReady=false`` 时照样 200 + 完整 payload，原因放在
    ``integrityFailure``（排第一位的阻断项）与 ``sectionWarnings``（节内缺号）里。审核台的
    用途正是"在未就绪时告诉教师哪里不对"，抛错会把这份信息一起吞掉。

    所有 ``imageUrl``（页面图 + 资产图两批）在**一次** ``sign_download_urls`` 里签发：它先逐
    key 授权——跨租户/不存在的 key 在这里就 404，签不出 URL——再 ``asyncio.gather`` 把纯签名
    一次算完；每个 key 单独 await 一遍只会让几十张图的白板画廊串行等几十次调度点。

    租户作用域与 ``/sections`` 同一先例：``_get_document_or_404`` 把跨租户挡成 404，之后每条
    查询仍带 ``tenant_id`` 谓词（深度防御，不依赖调用方记得过滤）。
    """
    document = await _get_document_or_404(session, ctx, document_id)

    pages = list(
        (
            await session.execute(
                select(Page)
                .where(Page.tenant_id == ctx.tenant_id, Page.document_id == document_id)
                .order_by(Page.page_number, Page.id)
            )
        )
        .scalars()
        .all()
    )
    sections = list(
        (
            await session.execute(
                select(DocumentSection)
                .where(
                    DocumentSection.tenant_id == ctx.tenant_id,
                    DocumentSection.document_id == document_id,
                )
                .order_by(DocumentSection.ordinal, DocumentSection.id)
            )
        )
        .scalars()
        .all()
    )
    questions = list(
        (
            await session.execute(
                select(Question).where(
                    Question.tenant_id == ctx.tenant_id, Question.document_id == document_id
                )
            )
        )
        .scalars()
        .all()
    )
    question_ids = [question.id for question in questions]

    facts_by_question = await _load_agreement_facts(session, ctx, question_ids)
    tags_by_question = await load_question_tags(session, question_ids, tenant_id=ctx.tenant_id)
    assets = await _load_questions_assets(session, ctx, question_ids)
    regions = await _load_questions_regions(session, ctx, question_ids)

    # 就绪判定：与 /sections 端点共用 _load_section_integrities + build_integrity，这里补上
    # 页码事实（页面行 vs. 跑完的识别 run）。reviewReady / integrityFailure / 缺号全部由
    # 领域层纯函数给出，路由不做第二份判断。
    section_integrities = await _load_section_integrities(session, ctx, document_id, sections)
    integrity = build_integrity(
        document_id=document_id,
        tenant_id=ctx.tenant_id,
        page_count=document.page_count,
        sections=section_integrities,
        stored_page_numbers=[page.page_number for page in pages],
        complete_page_numbers=await _load_complete_page_numbers(session, ctx, document_id),
    )
    failure = integrity_failure(integrity)
    gap_numbers = section_gaps(integrity)

    # 一次签发页面图 + 资产图两批（顺序：页面在前），再按位置切回两批。
    asset_keys = [asset.crop_key or asset.source_key for asset in assets]
    signed = await sign_download_urls(
        session, ctx, store, [*[page.storage_key for page in pages], *asset_keys]
    )
    page_urls = _require_signed(signed[: len(pages)])
    asset_urls = signed[len(pages) :]
    asset_url_by_id = {asset.id: url for asset, url in zip(assets, asset_urls, strict=True)}

    assets_by_question: dict[UUID, list[QuestionAssetOut]] = {}
    for asset in assets:
        assets_by_question.setdefault(asset.question_id, []).append(
            QuestionAssetOut.model_validate(asset).model_copy(
                update={"image_url": asset_url_by_id[asset.id]}
            )
        )
    regions_by_question: dict[UUID, list[QuestionRegionOut]] = {}
    for region in regions:
        regions_by_question.setdefault(region.question_id, []).append(
            QuestionRegionOut.model_validate(region)
        )
    questions_by_section: dict[UUID, list[Question]] = {}
    for question in questions:
        questions_by_section.setdefault(question.section_id, []).append(question)

    section_outputs: list[DocumentSectionReviewOut] = []
    for section in sections:
        # 题序：冲突/单侧独有/降级/无 variant 在前，自动入库（both_agree）恒为最后一名——
        # 见 review_view.REVIEW_AGREEMENT_RANK。非题目节照旧出现在列表里（只是没有题）。
        rows = sorted(
            questions_by_section.get(section.id, []),
            key=lambda question: review_sort_key(
                _agreement_of(facts_by_question, question.id), question.number, question.id
            ),
        )
        section_outputs.append(
            DocumentSectionReviewOut(
                id=section.id,
                ordinal=section.ordinal,
                label=section.label,
                subject=section.subject,
                is_question_section=section.is_question_section,
                page_from=section.page_from,
                page_to=section.page_to,
                missing_numbers=gap_numbers.get(section.id, []),
                questions=[
                    _question_review_out(
                        question,
                        tags=tags_by_question.get(question.id, []),
                        facts=facts_by_question.get(question.id),
                        assets=assets_by_question.get(question.id, []),
                        regions=regions_by_question.get(question.id, []),
                    )
                    for question in rows
                ],
            )
        )

    return DocumentReviewOut(
        document=DocumentOut.model_validate(document),
        pages=[
            ReviewPageOut(
                id=page.id,
                page_number=page.page_number,
                width=page.width,
                height=page.height,
                status=page.status,
                image_url=url,
            )
            for page, url in zip(pages, page_urls, strict=True)
        ],
        sections=section_outputs,
        review_ready=review_ready(integrity),
        integrity_failure=None
        if failure is None
        else IntegrityFailureOut(code=failure.code, numbers=list(failure.numbers)),
        section_warnings=[
            SectionGapOut(section_id=section_id, missing_numbers=numbers)
            for section_id, numbers in gap_numbers.items()
        ],
        stats=DocumentReviewStats(
            **asdict(
                review_stats(
                    [_agreement_of(facts_by_question, question.id) for question in questions]
                )
            )
        ),
    )


# ── 完成入库 / 删除（docs/rebuild/10 §2.5、实施计划 §1.2）─────────────────────────


class ApproveDocumentResult(CamelModel):
    """完成入库的回执。**只有这两个字段**——题目状态不在这里，见 ``approve_document``。"""

    document_id: UUID
    status: DocumentStatus


async def _resolve_invalid_question_numbers(
    session: AsyncSession,
    ctx: TenantContext,
    document_id: UUID,
    integrities: Sequence[SectionIntegrity],
) -> list[dict[str, object]]:
    """把每节的 ``invalid_numbers`` 解析成 ``{number, questionId, sectionId}`` 三元组。

    ``questionId`` 是审核台"跳转修正"按钮的依赖（实施计划 §3.8、docs/rebuild/10 §2.5 的
    ``第 5 题题号非法（"5-1"）→ [跳转修正]``）：没有它前端只能显示一句"题号非法"，点不过去。
    一次 ``(section_id, number) IN (...)`` 的联查就够了，不按节循环发查询。

    ``questionId`` 为 ``None`` 是**合法输出**：题号事实来自 ``questions`` 行，同一次读里本该
    必然查得到，但审核期间题目可能被另一个请求改掉/删掉——那种情况下让前端退化成"只显示
    题号、不给跳转"远好过编一个不存在的 id 出来（前端拿着它跳过去只会 404）。

    key 用**字面 camelCase**：``jianti_api.errors._camelize_extra()`` 只对 ``extra`` 的
    顶层键做 camelCase 转换，嵌在列表里的字典原样透传——写成 snake_case 的话前端拿到的是
    ``question_id``。
    """

    pairs: list[tuple[UUID | None, str]] = [
        (section.section_id, number)
        for section in integrities
        if section.is_question_section
        for number in section.invalid_numbers
    ]
    # ``questions.section_id`` 是 NOT NULL，``NULL = NULL`` 在 SQL 里恒为假——把无主节的
    # 题号排除在联查之外，它们的 ``questionId`` 自然是 null（见上面的 docstring）。
    lookup_pairs = [(section_id, number) for section_id, number in pairs if section_id is not None]
    question_id_by_pair: dict[tuple[UUID | None, str], UUID] = {}
    if lookup_pairs:
        rows = (
            await session.execute(
                select(Question.section_id, Question.number, Question.id).where(
                    Question.tenant_id == ctx.tenant_id,
                    Question.document_id == document_id,
                    tuple_(Question.section_id, Question.number).in_(lookup_pairs),
                )
            )
        ).all()
        question_id_by_pair = {
            (section_id, number): question_id for section_id, number, question_id in rows
        }

    return [
        {
            "number": number,
            "questionId": question_id_by_pair.get((section_id, number)),
            "sectionId": section_id,
        }
        for section_id, number in pairs
    ]


def _not_ready_detail(code: IntegrityCode, numbers: Sequence[int | str]) -> str | None:
    """``review_not_ready`` 面向教师的那句话（RFC7807 的 ``detail``）。

    缺页那一条与 docs/rebuild/06 §1.3 给的实例逐字一致（``缺少第 3、7 页，请重新上传补齐``），
    其余四条按 docs/rebuild/10 §2.5 横幅的语气给一句**带具体编号**的话——"操作失败"这种文案
    是同一节明确点名不要的。``numbers`` 为空时返回 ``None``，调用方落回
    ``ReviewNotReadyError.default_message``（"原卷尚未满足入库条件"），而不是拼出
    "缺少第  页"这种残缺句子。
    """

    if not numbers:
        return None
    joined = "、".join(str(number) for number in numbers)
    if code is IntegrityCode.MISSING_PAGES:
        return f"缺少第 {joined} 页，请重新上传补齐"
    if code is IntegrityCode.UNEXPECTED_PAGES:
        return f"第 {joined} 页超出原卷页数，请重新上传补齐"
    if code is IntegrityCode.INCOMPLETE_PAGES:
        return f"第 {joined} 页尚未完成识别，请等识别完成后重试"
    if code is IntegrityCode.INVALID_QUESTION_NUMBERS:
        return f"题号非法（{joined}），请修正后重试"
    return "原卷没有可入库的题目，请先完成识别"


async def _review_not_ready_error(
    session: AsyncSession,
    ctx: TenantContext,
    document_id: UUID,
    integrity: DocumentIntegrity,
) -> ReviewNotReadyError:
    """把"未就绪"事实翻译成 ``review_not_ready``（409）的 ``extra`` 载荷。

    **三个键恒在**（``failureCode`` / ``missingPageNumbers`` / ``invalidNumbers``）：前端
    渲染横幅时不需要为"这个键这次有没有"写分支，不适用的一档给空数组。``integrity_failure()``
    是**排第一位**的阻断原因（五档优先级链），所以 ``missingPageNumbers`` 只在缺页就是那个
    首要原因时才非空——一档一档地报，修完第一档才看得见第二档，与旧实现的 if/else 链一致。
    """

    failure = integrity_failure(integrity)
    failure_code = IntegrityCode.MISSING_PAGES if failure is None else failure.code
    # 防御分支（`failure is None` 但 `review_ready()` 为假）：``page_count <= 0`` 时 pages_ok
    # 为假，而五档链一条都不命中（没有缺失页码、没有多余页码、没有未完成页、没有非法题号、
    # 题目数还可能大于 0）。不是 500 的场景——照样按 review_not_ready 报，档位落到
    # missing_pages（"一页都没有"正是缺页的极端情形），编号列表为空。
    numbers: Sequence[int | str] = () if failure is None else failure.numbers
    return ReviewNotReadyError(
        _not_ready_detail(failure_code, numbers),
        failure_code=failure_code.value,
        missing_page_numbers=list(integrity.missing_page_numbers),
        invalid_numbers=await _resolve_invalid_question_numbers(
            session, ctx, document_id, integrity.sections
        ),
    )


@router.post(
    "/{document_id}/approve",
    response_model=ApproveDocumentResult,
    operation_id="approveDocument",
    summary="完成入库（reviewReady 是硬门槛；成功后原卷置 complete，题目状态不动）",
)
async def approve_document(
    document_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> ApproveDocumentResult:
    """``docs/rebuild/10`` §2.5 的硬门槛：页码连续 ``1..pageCount`` 且每节题号合法、至少一题。

    就绪判定与 ``GET /documents/{id}/review`` / ``/sections`` **共用同一处组装**
    （``_load_section_integrities`` + ``build_integrity`` + ``review_ready``），路由不做第二份
    判断——两处各写一半必然漂移，而"横幅说就绪、入库说未就绪"是这一屏最难查的一类 bug。
    节内缺号（``section_gaps``）在这里**不参与**判定：决策 18 把它降级为提示，教师可忽略并
    直接入库（docs/rebuild/10 §2.5）。

    成功时**只**把 ``documents.status`` 置为 ``complete``。**刻意不动题目状态**：题目的
    ``approved``/``needs_human_review`` 由审核台上的逐题操作决定（T3 的 ``PATCH /questions/{id}``），
    文档级的"完成入库"不是一次批量批准——规格里根本没有"approve 连带批准全部题目"这条，
    真那么做会把教师明确标为"待复核"的题一起放行。所以这里没有题目 UPDATE 语句，也没有
    "题目进入题库"的副作用（`docs/rebuild/10` 验收清单第 4 条说的"题目进入题库"指的是这道
    门槛放行后教师能继续把题目推进题库，不是这一步替教师做决定）。
    """

    document = await _get_document_or_404(session, ctx, document_id)

    sections = list(
        (
            await session.execute(
                select(DocumentSection)
                .where(
                    DocumentSection.tenant_id == ctx.tenant_id,
                    DocumentSection.document_id == document_id,
                )
                .order_by(DocumentSection.ordinal, DocumentSection.id)
            )
        )
        .scalars()
        .all()
    )
    section_integrities = await _load_section_integrities(session, ctx, document_id, sections)
    stored_page_numbers = list(
        (
            await session.execute(
                select(Page.page_number).where(
                    Page.tenant_id == ctx.tenant_id, Page.document_id == document_id
                )
            )
        ).scalars()
    )
    integrity = build_integrity(
        document_id=document_id,
        tenant_id=ctx.tenant_id,
        page_count=document.page_count,
        sections=section_integrities,
        stored_page_numbers=stored_page_numbers,
        complete_page_numbers=await _load_complete_page_numbers(session, ctx, document_id),
    )

    if not review_ready(integrity):
        error = await _review_not_ready_error(session, ctx, document_id, integrity)
        raise error

    document.status = DocumentStatus.COMPLETE
    await session.flush()
    return ApproveDocumentResult(document_id=document.id, status=document.status)


class DeleteDocumentRequest(CamelModel):
    mode: Literal["with_questions", "source_only"]


class DeleteDocumentResult(CamelModel):
    deleted: bool
    mode: Literal["with_questions", "source_only"]
    questions_retained: bool
    file_delete_failures: int


async def _collect_document_object_keys(
    session: AsyncSession, ctx: TenantContext, document: Document
) -> list[str]:
    """这份原卷在对象存储里占用的全部 key（原卷 PDF + 页面图 + 题目裁剪图）。

    只在 ``with_questions`` 分支用：三条来源的行都要随文档一起消失，对象留着只会等 GC。
    ``source_only`` 只删原卷对象——它**特意保留** pages 行与题目行，把页面对象删掉却留着指向
    它们的行，会让审核台的页面图签出一堆 404 的 URL。

    ``question_assets.source_key`` 刻意**不收**：它指向页面渲染图或 PDF 里的 XObject 图，
    与 ``pages`` 行**共享**同一个对象，页面图上面已经收过了。``crop_key`` 才是每道题自己
    一份的裁剪图（``crop_key(document_id, question_id, asset_id)``），也包含变式生成图的
    那个前缀（``generated_key`` 同样写在 ``crop_key`` 列上，见 storage_keys 的说明）——
    本分支删的正是这些题，连带它们的题图一起删是对的。
    """

    keys: list[str] = [document.original_key] if document.original_key else []
    keys.extend(
        (
            await session.execute(
                select(Page.storage_key).where(
                    Page.tenant_id == ctx.tenant_id, Page.document_id == document.id
                )
            )
        ).scalars()
    )
    keys.extend(
        crop_key
        for crop_key in (
            await session.execute(
                select(QuestionAsset.crop_key)
                .join(Question, Question.id == QuestionAsset.question_id)
                .where(
                    QuestionAsset.tenant_id == ctx.tenant_id,
                    Question.document_id == document.id,
                )
            )
        ).scalars()
        if crop_key is not None
    )
    return keys


async def _delete_objects_best_effort(store: StoragePort, keys: Sequence[str]) -> int:
    """尽力删除对象，返回**没删掉**的个数——永远不抛，永远不阻断这次请求。

    存储删除在本项目里是显式**非事务性**的（实施计划 §1.2、``docs/rebuild/06`` §4.6）：
    PDF/图片这些字节的正式清理路径是 ``jianti-admin gc-objects`` 的 mark-sweep（没有行再
    引用它们时自然被扫掉），删除端点顺手删一次只是让常见情况立刻省下空间。因此存储层说
    "不"（对象不存在、MinIO 连不上、权限不对）都不该让一次已经成功的数据库删除变成 500——
    行已经没了，报错只会让教师重试一次注定也删不掉的请求。

    去重在这里做（``dict.fromkeys`` 保序）：同一张题图被两道题共用是可能的，
    ``remove_objects`` 收一份重复 key 只是浪费一次往返。全空（比如 ``source_only`` 时
    ``original_key`` 本来就没写过）直接返回 0，不去打存储。
    """

    unique_keys = [key for key in dict.fromkeys(keys) if key]
    if not unique_keys:
        return 0
    try:
        failed = await store.delete_many(unique_keys, bucket=Bucket.DOCUMENTS)
    except Exception:  # 存储故障绝不能让已完成的删除变成 500，见 docstring
        return len(unique_keys)
    return len(failed)


@router.post(
    "/{document_id}/delete",
    response_model=DeleteDocumentResult,
    operation_id="deleteDocument",
    summary="删除原卷（with_questions 连题目硬删 / source_only 只移除原卷来源）",
)
async def delete_document(
    document_id: UUID,
    payload: DeleteDocumentRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
    session: Annotated[AsyncSession, Depends(get_session)],
    store: Annotated[StoragePort, Depends(storage)],
) -> DeleteDocumentResult:
    """取代旧系统 ``DELETE /api/documents/{id}`` 携带 JSON body 的那一处（06 硬规则：不用
    DELETE 带 body）。

    两种模式的区别只在"题目留不留"，**响应形状两种模式一样**（``DeleteDocumentResult``）：

    - ``with_questions``：整份文档硬删。``documents → document_sections/questions/pages``
      都是 CASCADE，但 ``paper_items``/``assignment_items``/``submission_scores`` 对
      ``questions`` 是 **RESTRICT**（docs/rebuild/04 §4.4）——题目一旦被组卷或布置过，
      数据库会拒绝这次删除。捕获那个 ``IntegrityError``、回滚到 SAVEPOINT，再抛
      **类型化的** ``document_has_referenced_questions``（409，Task 7 新增的错误码），
      而不是让旧系统那种裸 500 漏出去。
    - ``source_only``：清 ``original_key`` + 写 ``source_removed_at``，**题目与页面一行不删**。
      这是"原卷来源被我删掉了，但已入库的题还要用"的场景（``files_acl`` 里那条"来源已移除
      不能继续上传"的 409 判定的输入）。

    ``deleted`` 恒为 ``true``——它是"这次操作执行成功"的回执，不是"某一行是否被删掉"
    （照旧系统 ``app/api/documents/[documentId]/route.ts`` 的语义）；"题目还在不在"由
    ``questionsRetained`` 表达。存储删除是尽力而为的，失败个数进 ``fileDeleteFailures``。
    """

    document = await _get_document_or_404(session, ctx, document_id)

    if payload.mode == "source_only":
        original_key = document.original_key
        document.original_key = None
        document.source_removed_at = now()
        await session.flush()
        failures = await _delete_objects_best_effort(store, [original_key] if original_key else [])
        return DeleteDocumentResult(
            deleted=True,
            mode="source_only",
            questions_retained=True,
            file_delete_failures=failures,
        )

    object_keys = await _collect_document_object_keys(session, ctx, document)
    # SAVEPOINT 包住这次 DELETE 是必需的（与 ``create_document`` 的 INSERT 同款理由）：
    # PostgreSQL 在一条语句失败后会把整个事务标记为已中止，后续任何语句都会先炸
    # ``InFailedSqlTransactionError``——捕获异常本身不够，必须让这次失败待在能单独回滚的
    # SAVEPOINT 里，session 剩下的部分才可用（也是这个模式能在 tests/api 的内存 SQLite 上
    # 原样编译、原样工作的原因）。回滚之后**没有任何行被删掉**——不存在"删了一半"的中间态。
    nested = await session.begin_nested()
    await session.delete(document)
    try:
        await session.flush()
    except IntegrityError:
        await nested.rollback()
        raise DocumentHasReferencedQuestionsError() from None
    await nested.commit()

    failures = await _delete_objects_best_effort(store, object_keys)
    return DeleteDocumentResult(
        deleted=True,
        mode="with_questions",
        questions_retained=False,
        file_delete_failures=failures,
    )
