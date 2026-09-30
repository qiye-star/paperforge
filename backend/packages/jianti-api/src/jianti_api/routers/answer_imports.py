"""``/documents/{document_id}/answer-imports``：答案卷补充导入的三个端点。

规格 ``docs/rebuild/10`` §2.6（五个硬伤）、实施计划 §1.2 与契约裁定 #4；纯逻辑（提示词、
响应解析、按页累积、人工绑定、四类分区）住在 ``jianti_domains.ingestion.answer_import``，
本模块只做装配：租户/归属校验 → 读页图 → 调网关 → 按页累计 → （``final`` 时）写库 →
组装响应。三个端点回给前端的形状由**同一个** ``_build_answer_import_payload()`` 产出。

## 旧实现（``app/api/documents/[documentId]/answers/route.ts``）的五个硬伤落在这里的哪一步

1. **必须已有 approved 题目、否则 409** —— 不存在这条门槛：``_load_target_index()`` 取目标卷
   **全部**题目，不分 ``status``（匹配规则在 ``answer_matching`` 规则 3）。
2. **整卷扁平 ``Map`` + ``String(number).trim()`` 精确相等** —— 题号交
   ``normalize_answer_number()``，节维度靠 ``section_keys``（每节的 ``label``/``subject``）
   喂给 ``match_answers``；模型被提示词要求回传页面上的节标题。
3. **每个匹配无条件写库（``CASE WHEN ... THEN``，连 approved 题的答案都盖）** ——
   只有 ``final=true``（和 ``bind``）才写，且每个匹配都过 ``decide_answer_write()``：
   默认只填空，``overwrite=true`` 才覆盖非 approved 题，**已 approved 题的现有答案永不被改写**。
4. **非 final 批次也落库（半截导入直接污染题库）** —— 非 final **一个题目行都不碰**，
   只把本批抽取结果存进 ``answer_imports.result_json``。
5. **``unknownNumbers`` 只能看不能动** —— ``bind`` 端点把某个题号人工指到指定题目。

外加两条规格明文禁止/要求的：

- **图片字节绝不进 JSON body**：请求体里只有 ``sourceDocumentId`` + ``pageNumbers``，页图
  由服务端从对象存储读（旧实现把 base64 dataURL 塞进请求体，是文档 06 点名的反模式）。
- **绝不覆盖已批准题目的现有答案**：见上第 3 条。

## 每页一次模型调用，而不是整批一次

``answer_import.py`` 的模块 docstring 已经论证过：``result_json`` 按**页号**累积、同一页重发
**替换**该页记录，这套幂等性只有"一页一次调用"才成立——整批一次调用时模型不会告诉我们某条
答案来自哪一页。代价是**同一道题可能被跨页的两条抽取项各命中一次**（答案印在前一页、解析
印在后一页）：纯匹配层按抽取项输出，会把它们吐成两条同 ``question_id`` 的 ``AnswerMatch``。
端点在**写库前**与**组装响应前**各调一次 ``merge_matches_by_question()`` 把它们并成一条，
所以"一道题只写一次、答案与解析都带上"与页序无关。批大小由前端按"每次 4 页"决定
（实施计划 §2.6），服务端另有 ``MAX_BATCH_PAGES`` 成本护栏。

超时**不另造一层**：``ModelPort.complete()`` 用的是 ``profile.timeout_seconds`` 那次 httpx
请求的整体超时；网关自己的空闲超时（``STREAM_IDLE_TIMEOUT_SECONDS``）只作用于
``stream()``——本模块只走 ``complete()``，所以复用到的就是前者，没有第二套计时器。
"""

from __future__ import annotations

import base64
from dataclasses import dataclass
from typing import Annotated, Final
from uuid import UUID

from fastapi import APIRouter, Depends
from pydantic import ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.enums import AnswerImportStatus, AnswerStatus
from jianti_adapters.db.models.bank import Question
from jianti_adapters.db.models.ingestion import (
    AnswerImport,
    Document,
    DocumentSection,
    Page,
)
from jianti_adapters.db.repository import TenantRepository
from jianti_adapters.models.registry import resolve_profile
from jianti_api.deps import get_session, model, require, storage
from jianti_api.document_access import owned_document_conditions
from jianti_api.routers.documents import _get_document_or_404
from jianti_api.schemas import CamelModel
from jianti_core.errors import (
    InvalidStorageKeyError,
    JiantiError,
    NotFoundError,
    PayloadTooLargeError,
    StorageObjectMissingError,
    ValidationError,
)
from jianti_core.types import TenantContext
from jianti_domains.identity.policy import Action
from jianti_domains.ingestion.answer_import import (
    ANSWER_IMPORT_SYSTEM_PROMPT,
    MAX_BATCH_PAGES,
    AnswerImportTarget,
    assemble_answer_import_matches,
    build_answer_import_user_text,
    find_extracted,
    from_json,
    merge_batch,
    merge_matches_by_question,
    parse_answer_import_response,
    strip_empty_answers,
    to_json,
    with_bind,
)
from jianti_domains.ingestion.answer_matching import (
    AnswerMatch,
    TargetQuestion,
    decide_answer_write,
)
from jianti_domains.model_calls import (
    ModelCallRequest,
    ModelImage,
    UsageContext,
    UsagePurpose,
)
from jianti_domains.ports import ModelPort, StoragePort
from jianti_domains.storage_keys import LIMITS, DocumentKey, Purpose, bucket_for, parse_key

router = APIRouter(prefix="/documents", tags=["documents"])

#: 单页图片的读取上限，与识题服务（``ingestion/service.py``）同源——超出即 ``413``，
#: 绝不能指望 ``StoragePort.get_bytes`` 帮忙发现（它是**截断**不是拒绝）。
_MAX_PAGE_BYTES: Final[int] = LIMITS[Purpose.PAGE].max_bytes

#: 出参 JSON 的 token 上限。整数与识题管道（``service._EXTRACTION_MAX_OUTPUT_TOKENS``）一致，
#: 单页答案卷的产出量只会更小；不在``ModelCallRequest`` 里留空（那样就把上限交给各协议
#: 各自的默认值，三家不一致）。
_ANSWER_IMPORT_MAX_OUTPUT_TOKENS: Final[int] = 32768

#: 扩展名 → media type。``ingestion/service.py`` 里同一张表是私有的（``_MEDIA_TYPE_BY_EXTENSION``），
#: 没有公开的共享等价物；这张表只有三个条目、且两张表分属不同层的装配代码，抄一份比在领域层
#: 造一个"谁都来用"的公共常量更不容易漂——真要漂了，受影响的是模型侧的一个 media type 标签，
#: 不是任何存储/校验决策（那些都走 ``LIMITS[Purpose.PAGE]``）。
_MEDIA_TYPE_BY_EXTENSION: Final[dict[str, str]] = {
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "png": "image/png",
    "webp": "image/webp",
}


# ── 出参形状（冻结，三个端点共用）────────────────────────────────


class AnswerImportMatchOut(CamelModel):
    """一条命中。``answer_text``/``analysis_text`` 是契约裁定 #4 追加的两项（实施计划 §1.2
    原本只写了 ``sectionId/number/questionId/confidence``）——前端要能预览"这条答案将要
    写进去什么"，而预览必须在 ``final`` 之前就能看到，所以文本跟着命中一起回传。
    """

    section_id: UUID
    number: str
    question_id: UUID
    confidence: float
    answer_text: str
    analysis_text: str


class AnswerImportOut(CamelModel):
    """三个端点共用的响应体。``status`` 是 import 行的状态（``processing`` 只表示"这批收下了、
    还可能继续补"，不代表失败）；四类分区与 ``answer_matching.AnswerMatchResult`` 同名同义。
    """

    import_id: UUID
    status: AnswerImportStatus
    matches: list[AnswerImportMatchOut]
    low_confidence_numbers: list[str]
    unknown_numbers: list[str]
    missing_numbers: list[str]


class AnswerImportBatchRequest(CamelModel):
    """``POST .../batches`` 的请求体。

    ``import_id`` 缺省时新建一行导入并返回它的 id；带上时必须是**本目标卷**的既有导入
    （否则 404）。``extra="forbid"`` 是这里一条实打实的防线：旧实现往这个 body 里塞
    base64 dataURL 的 ``images`` 数组，多传一个键就 422，不给那条反模式留回头的路。
    """

    model_config = ConfigDict(extra="forbid")
    import_id: UUID | None = None
    source_document_id: UUID
    source_name: str = Field(min_length=1, max_length=200)
    final: bool
    page_numbers: list[int] = Field(min_length=1)
    overwrite: bool = False


class AnswerImportBindRequest(CamelModel):
    """``POST .../bind`` 的请求体：把某个（匹配不上的）题号人工指到一道题。"""

    model_config = ConfigDict(extra="forbid")
    number: str = Field(min_length=1, max_length=64)
    question_id: UUID
    overwrite: bool = False


class _AnswerImportRepository(TenantRepository[AnswerImport]):
    model = AnswerImport


# ── 目标卷题目清单（三处共用一份：匹配、提示词、写库）──────────────


@dataclass(frozen=True, slots=True)
class _TargetIndex:
    """目标卷全部题目的三种投影，一次查询装配出来。

    ``match_answers`` 要 ``questions`` + ``section_keys``；提示词要 ``prompt_targets``；
    写库要拿到**活的 ORM 行**（``rows_by_id``）才能改 ``answer``——用 ``TargetQuestion``
    那份快照改不动任何东西。三份投影必须来自同一次查询，否则删/改题号时三者会互相错位。
    """

    rows_by_id: dict[UUID, Question]
    questions: tuple[TargetQuestion, ...]
    section_keys: dict[UUID, list[str]]
    prompt_targets: tuple[AnswerImportTarget, ...]


def _number_sort_key(number: str) -> tuple[int, int, str]:
    """题号排序键：纯半角数字按**数值**排（``2`` 在 ``10`` 前面），其余按字符串排在后面。

    只影响提示词里题目清单的顺序（模型看着顺眼一些）与匹配的确定性，不参与任何判定。
    """
    text = number.strip()
    if text.isascii() and text.isdigit():
        return (0, int(text), "")
    return (1, 0, text)


async def _load_target_index(
    session: AsyncSession, ctx: TenantContext, document_id: UUID
) -> _TargetIndex:
    """读目标卷全部题目（不分 ``status``，硬伤 #1）+ 它们所属分节。

    一条 ``questions ⋈ document_sections`` 查询，不按节分多次查——``section_id`` 是
    NOT NULL 外键且分节与题目必属同一份文档，内连接不会丢行。节内题号在 Python 侧按
    ``_number_sort_key`` 排序（SQL 的字符串排序会让 ``10`` 排在 ``2`` 前面）。
    """
    rows = (
        await session.execute(
            select(Question, DocumentSection)
            .join(DocumentSection, Question.section_id == DocumentSection.id)
            .where(
                Question.tenant_id == ctx.tenant_id,
                Question.document_id == document_id,
            )
        )
    ).all()
    ordered = sorted(
        rows,
        key=lambda pair: (
            pair[1].ordinal,
            _number_sort_key(pair[0].number),
        ),
    )

    section_keys: dict[UUID, list[str]] = {}
    prompt_targets: list[AnswerImportTarget] = []
    for row, section in ordered:
        # ``label`` 是节名（``第一节``），``subject`` 是学科（``数学``）——两者都是模型可能
        # 从页面上抄下来的东西，任何一个对上就算这一节被认出来了（见 answer_matching 的
        # `_resolve_section`）。空串/null 的丢掉：空 key 会命中一切。
        section_keys.setdefault(
            section.id, [key for key in (section.label, section.subject) if key]
        )
        prompt_targets.append(
            AnswerImportTarget(
                number=row.number,
                stem=row.stem or "",
                section_label=section.label,
            )
        )

    return _TargetIndex(
        rows_by_id={row.id: row for row, _section in ordered},
        questions=tuple(
            TargetQuestion(
                question_id=row.id,
                section_id=row.section_id,
                number=row.number,
                # 未 flush 的新行 ``answer`` 可能是 None，DB 约束是 NOT NULL——快照里统一成 ""。
                answer=row.answer or "",
                status=row.status,
            )
            for row, _section in ordered
        ),
        section_keys=section_keys,
        prompt_targets=tuple(prompt_targets),
    )


# ── 唯一的响应组装出口 ──────────────────────────────────────────


def _to_match_out(match: AnswerMatch) -> AnswerImportMatchOut:
    return AnswerImportMatchOut(
        section_id=match.section_id,
        number=match.number,
        question_id=match.question_id,
        confidence=match.confidence,
        answer_text=match.answer_text,
        analysis_text=match.analysis_text,
    )


async def _build_answer_import_payload(
    session: AsyncSession,
    ctx: TenantContext,
    row: AnswerImport,
) -> AnswerImportOut:
    """三个端点**唯一**的响应组装函数（brief 的一致性要求：一处实现，别写三遍）。

    它每次都用 ``row.result_json`` 的**当前**内容、以及**当场重新查询**的题目行重新匹配，
    不缓存上一次的匹配结果——累积是唯一事实来源，``matches``/四个分区都是它的纯函数
    （加上 ``binds``）。重新查题目行而不是复用调用方手里那份快照是刻意的：``final`` 与
    ``bind`` 会在写完库之后立刻调这里，复用写之前的快照会让 ``missing_numbers`` 说谎
    （"还是缺"），而写后的活行才给出正确的终态。多一条 SELECT 换"调用方不需要证明
    快照新鲜度"，这笔交易很划算。
    """
    index = await _load_target_index(session, ctx, row.document_id)
    assembled = assemble_answer_import_matches(
        questions=list(index.questions),
        section_keys=index.section_keys,
        accumulation=from_json(row.result_json),
    )
    # 同一道题的多条命中先并成一条（``merge_matches_by_question``）——回前端的形状是"每道题
    # 一条命中、字段齐备"，不暴露"答案在一页、解析在另一页"这种抽取项粒度的中间态。
    # ``low_confidence_numbers``/``missing_numbers`` 不从合并后的命中重算：前者是冻结模块
    # 的口径（某题一条记录低置信即算低，保守侧），后者按 ``question_id`` 判"有没有非空答案
    # 文本"、合并前后不变。
    return AnswerImportOut(
        import_id=row.id,
        status=row.status,
        matches=[
            _to_match_out(match) for match in merge_matches_by_question(assembled.matches)
        ],
        low_confidence_numbers=list(assembled.low_confidence_numbers),
        unknown_numbers=list(assembled.unknown_numbers),
        missing_numbers=list(assembled.missing_numbers),
    )


# ── 写库（final 与 bind 共用）────────────────────────────────────


async def _apply_matches(
    session: AsyncSession,
    index: _TargetIndex,
    matches: tuple[AnswerMatch, ...],
    *,
    overwrite: bool,
) -> None:
    """把命中写进题目行——**唯一**的写答案路径，``final`` 与 ``bind`` 都走这里。

    每条命中先过 ``decide_answer_write``（硬伤 #3）：现有答案为空 → 写；现有答案非空且
    题目已 approved → **永不写**；其余只在 ``overwrite=true`` 时写。

    ``answer``/``analysis`` 各自**只在非空时**赋值——逐字移植旧实现
    ``UPDATE questions SET answer = CASE WHEN ? <> '' THEN ? ELSE answer END`` 的半更新语义：
    一条只带回解析（``answer=""``）的命中不该把题目已有的答案抹成空串。
    判空用 ``.strip()`` 而不是 ``<> ''``：纯空白与空串在这里是同一件事，而
    ``decide_answer_write`` 也按 ``.strip()`` 认空——两处口径必须一致，否则会出现
    "判定为可写、实际什么都没写"的空转。

    最后按 R18 重算 ``answer_status``：写路径只要可能改动了 ``answer``，就同步把状态
    重算成空 → ``missing`` / 非空 → ``present``，不留给下一个读者一个说谎的状态列。
    """
    for match in matches:
        question = index.rows_by_id.get(match.question_id)
        if question is None:
            # 纵深防御：索引与命中集来自同一次装配，正常不可能走到这里。
            continue
        if not decide_answer_write(
            existing_answer=question.answer or "",
            existing_status=question.status,
            overwrite=overwrite,
        ):
            continue
        if match.answer_text.strip():
            question.answer = match.answer_text
        if match.analysis_text.strip():
            question.analysis = match.analysis_text
        question.answer_status = (
            AnswerStatus.MISSING if not (question.answer or "").strip() else AnswerStatus.PRESENT
        )
    await session.flush()


# ── 页图读取 ────────────────────────────────────────────────────


async def _load_page_image(
    store: StoragePort,
    *,
    tenant_id: UUID,
    source_document_id: UUID,
    source_name: str,
    page: Page,
) -> ModelImage:
    """从对象存储读一页答案卷图片，转成 ``ModelImage``。与识题服务同一套读法（``stat()``
    先探大小 → 再 ``get_bytes``），差别只有图片标签的文案：``page_label()`` 说的是
    "原试卷第 N 页"，而这张图是**答案文件**，标签跟着说错会把模型的注意力引偏。
    """
    parsed = parse_key(page.storage_key)
    if not isinstance(parsed, DocumentKey) or parsed.document_id != source_document_id:
        raise InvalidStorageKeyError(
            f"答案卷第 {page.page_number} 页的存储 key 与所属文档不匹配",
            page_number=page.page_number,
        )
    bucket = bucket_for(parsed, tenant_id=tenant_id)
    # ``get_bytes(max_bytes=...)`` 是**截断**不是拒绝，靠它发现超限会静默把半张图发给模型。
    stat = await store.stat(page.storage_key, bucket=bucket)
    if stat is None:
        raise StorageObjectMissingError(
            f"答案卷第 {page.page_number} 页图片的存储对象缺失，无法读取",
            page_number=page.page_number,
            storage_key=page.storage_key,
        )
    if stat.size > _MAX_PAGE_BYTES:
        raise PayloadTooLargeError(
            f"答案卷第 {page.page_number} 页图片超过单页 {_MAX_PAGE_BYTES // (1024 * 1024)}MB 上限",
            page_number=page.page_number,
        )
    data = await store.get_bytes(page.storage_key, bucket=bucket, max_bytes=_MAX_PAGE_BYTES)
    return ModelImage(
        label=f"下面是答案文件《{source_name}》的第 {page.page_number} 页：",
        media_type=_MEDIA_TYPE_BY_EXTENSION.get(parsed.extension, "image/jpeg"),
        data_base64=base64.b64encode(data).decode("ascii"),
    )


# ── 导入行 ──────────────────────────────────────────────────────


async def _get_answer_import_or_404(
    session: AsyncSession, ctx: TenantContext, document_id: UUID, import_id: UUID
) -> AnswerImport:
    """取一条导入行：既要属于当前租户，又要属于**路径上的这份目标卷**。

    ``TenantRepository`` 已经挡掉跨租户；``document_id`` 这一比是必需的而不是多余的——
    import id 是从响应里回传的，客户端拿一份别的试卷的 import id 打到这条路径上，
    不比对就会把答案写进另一份试卷。跨租户/跨文档一律 404（不是 403），与全系统一致。
    """
    row = await _AnswerImportRepository(session, ctx.tenant_id).get(import_id)
    if row is None or row.document_id != document_id:
        raise NotFoundError()
    return row


# ── 端点 1：提交一批 ────────────────────────────────────────────


@router.post(
    "/{document_id}/answer-imports/batches",
    response_model=AnswerImportOut,
    operation_id="createAnswerImportBatch",
    summary="提交一批答案卷页图：回抽答案、按页累计并与目标卷题目匹配",
)
async def create_answer_import_batch(
    document_id: UUID,
    payload: AnswerImportBatchRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
    session: Annotated[AsyncSession, Depends(get_session)],
    store: Annotated[StoragePort, Depends(storage)],
    model_port: Annotated[ModelPort, Depends(model)],
) -> AnswerImportOut:
    """答案卷补充导入的主入口。

    ``final=false``：只累计（读图 → 调模型 → 按页写进 ``result_json``），
    **一个题目行都不写**，``status`` 保持 ``processing``，回一份"如果把现在这份累积全写进去
    会是什么样"的快照（前端据此显示未匹配题号、让教师人工绑定）。
    ``final=true``：并入本批之后对全部累积匹配、按 ``decide_answer_write`` 写库、
    ``status=complete``。

    失败（模型调用抛错、响应解不动）时把该行标 ``failed`` + ``error`` 文案，**显式 commit**
    之后再抛原样的类型化错误——请求级 session 在异常路径上会回滚，不显式提交的话这次失败
    会连同导入行一起消失，客户端拿不到任何可重试的目标。错误里带 ``import_id``（旧实现
    的 502 body 也是这么做的），客户端据此带同一个 ``importId`` 重试；重试会先把状态复位成
    ``processing``，而按页累积保证重发同一批是幂等的。
    """
    document = await _get_document_or_404(session, ctx, document_id)

    # 答案卷本身必须也是调用方能打开的一份文档（跨租户 / 别的老师上传的 → 404，终审 C1）。
    source = (
        await session.execute(
            select(Document).where(
                Document.id == payload.source_document_id,
                *owned_document_conditions(ctx),
            )
        )
    ).scalar_one_or_none()
    if source is None:
        raise NotFoundError()

    page_numbers = sorted(set(payload.page_numbers))
    if len(page_numbers) > MAX_BATCH_PAGES:
        raise ValidationError(
            f"单批最多 {MAX_BATCH_PAGES} 页，本次提交了 {len(page_numbers)} 页",
            max_batch_pages=MAX_BATCH_PAGES,
        )
    if page_numbers[0] < 1:
        raise ValidationError("页码必须从 1 开始", page_numbers=page_numbers)

    # 页码必须属于**这份答案卷**：查询按 source.id 收口，跨文档的页码自然查不到 → 404。
    pages = list(
        (
            await session.execute(
                select(Page)
                .where(
                    Page.tenant_id == ctx.tenant_id,
                    Page.document_id == source.id,
                    Page.page_number.in_(page_numbers),
                )
                .order_by(Page.page_number)
            )
        )
        .scalars()
        .all()
    )
    found = {page.page_number for page in pages}
    if len(found) != len(page_numbers):
        raise NotFoundError(
            "答案卷缺少本次提交的页码",
            missing_page_numbers=[n for n in page_numbers if n not in found],
        )

    if payload.import_id is None:
        row = _AnswerImportRepository(session, ctx.tenant_id).add(
            AnswerImport(
                document_id=document.id,
                source_document_id=source.id,
                source_name=payload.source_name,
                status=AnswerImportStatus.PROCESSING,
            )
        )
        await session.flush()
    else:
        row = await _get_answer_import_or_404(session, ctx, document_id, payload.import_id)
        # 同一份导入必须钉在同一份答案卷上：换一份答案卷意味着两批页码来自不同的卷子，
        # 混进同一个累积里会静默出错题答案。请求带来的 id 与行上的不一致 → 404。
        if row.source_document_id != source.id:
            raise NotFoundError()

    # 这是"重试复位"的位置：带同一个 importId 重发时状态从这里回到 processing，
    # 上一次失败留下的 error 文案同时清掉。放在读图/调模型之前——失败路径要能覆盖它。
    row.status = AnswerImportStatus.PROCESSING
    row.error = None
    row.source_name = payload.source_name

    try:
        profile = await resolve_profile(
            session, tenant_id=ctx.tenant_id, requires_vision=True
        )
        targets = await _load_target_index(session, ctx, document.id)

        accumulation = from_json(row.result_json)
        for page in pages:
            image = await _load_page_image(
                store,
                tenant_id=ctx.tenant_id,
                source_document_id=source.id,
                source_name=payload.source_name,
                page=page,
            )
            result = await model_port.complete(
                ModelCallRequest(
                    profile=profile,
                    system=ANSWER_IMPORT_SYSTEM_PROMPT,
                    text=build_answer_import_user_text(
                        source_name=payload.source_name,
                        page_numbers=[page.page_number],
                        targets=targets.prompt_targets,
                    ),
                    images=(image,),
                    # 用途沿用 PAGE_EXTRACTION：``UsagePurpose`` 没有 answer_import 成员，
                    # 而它的取值要落进 ``usage_records`` 的 CHECK 约束（加一个成员就是一条迁移）。
                    # 页码带上，账单里能看出这次调用是为哪一页付的钱。
                    meter=UsageContext(
                        purpose=UsagePurpose.PAGE_EXTRACTION,
                        document_id=document.id,
                        page_number=page.page_number,
                        page_count=len(pages),
                    ),
                    json_mode=True,
                    max_output_tokens=_ANSWER_IMPORT_MAX_OUTPUT_TOKENS,
                )
            )
            # 整页替换（幂等的全部机制），空答案 + 空解析的条目在入账前就丢掉。
            accumulation = merge_batch(
                accumulation=accumulation,
                page_number=page.page_number,
                answers=strip_empty_answers(parse_answer_import_response(result.text)),
            )
    except JiantiError as exc:
        row.status = AnswerImportStatus.FAILED
        row.error = exc.message
        # 请求级 session 在异常路径上会回滚（见 db/session.py::session_scope），不显式提交的话
        # 这次失败会连同导入行一起消失，客户端拿不到任何"可以重试哪一行"的线索。
        await session.commit()
        # 把 import id 挂进 RFC7807 的 extra（驼峰后是 ``importId``），客户端据此带同一个
        # ``importId`` 重试——首调就失败时它本来无从知道这个 id。旧实现的 502 body 里也回传了
        # importId，语义一致。原地改 ``extra`` 而不是造一个新异常：保住原异常的类（code/status/
        # retryable 全部照旧）与原始回溯。
        exc.extra = {**exc.extra, "import_id": row.id}
        raise

    row.result_json = to_json(accumulation)

    if not payload.final:
        # 非 final：**一个题目行都不碰**（硬伤 #4）。上面唯一写进去的是 import 行自己的
        # result_json —— 那是累积的载体，不是任何题目的答案。
        await session.flush()
        return await _build_answer_import_payload(session, ctx, row)

    assembled = assemble_answer_import_matches(
        questions=list(targets.questions),
        section_keys=targets.section_keys,
        accumulation=accumulation,
    )
    # 写库前先按题合并：同一道题若被跨页的两条抽取项各命中一次，这里必须只写一次、且带上
    # 两条记录里各字段最可信的值——否则第二条会被"现有答案已非空"的写库门槛挡掉，
    # 结果取决于页序（`answer_import.merge_matches_by_question` 的文档有完整论证）。
    await _apply_matches(
        session,
        targets,
        merge_matches_by_question(assembled.matches),
        overwrite=payload.overwrite,
    )
    row.status = AnswerImportStatus.COMPLETE
    # 组装函数重新查题目行，所以返回的 ``missing_numbers`` 是"这次写完还缺哪些"，不是写之前的。
    return await _build_answer_import_payload(session, ctx, row)


# ── 端点 2：重新拉取快照 ────────────────────────────────────────


@router.get(
    "/{document_id}/answer-imports/{import_id}",
    response_model=AnswerImportOut,
    operation_id="getAnswerImport",
    summary="重新拉取一次答案导入的匹配快照（轮询/刷新用）",
)
async def get_answer_import(
    document_id: UUID,
    import_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> AnswerImportOut:
    """只读地重放一次四类分区。前端刷新页面、或 ``bind`` 之后想再确认一次时用它。

    走的是与另外两个端点**同一个**组装函数，所以同一份累积 + 同一份题目清单在任何时刻
    得到的形状都逐字相同——没有第二条"读快照"的路径可能跟写路径漂开。
    """
    await _get_document_or_404(session, ctx, document_id)
    row = await _get_answer_import_or_404(session, ctx, document_id, import_id)
    return await _build_answer_import_payload(session, ctx, row)


# ── 端点 3：人工绑定（硬伤 #5）──────────────────────────────────


@router.post(
    "/{document_id}/answer-imports/{import_id}/bind",
    response_model=AnswerImportOut,
    operation_id="bindAnswerImport",
    summary="把一个题号的答案人工绑定到指定题目",
)
async def bind_answer_import(
    document_id: UUID,
    import_id: UUID,
    payload: AnswerImportBindRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> AnswerImportOut:
    """教师手动指派：模型抽到了 ``number`` 的答案，但匹配层没能唯一确定它属于哪道题
    （跨节同号、节内重号、全卷多候选……），于是它出现在 ``unknown_numbers`` 里。
    教师从审核台上选中一道题，这里就把那条答案写到那道题上。

    三处校验，缺一条都会静默写错地方：

    1. 目标题必须属于**路径上这份目标卷**且同租户 → 否则 404。
    2. ``number`` 必须真的在这次导入的累积结果里（含归一化回退：前端可能把 ``"01"``
       归一化成 ``"1"`` 再发回来）→ 找不到就 404，绝不"绑一个空答案上去"。
    3. 写之前同一套 ``decide_answer_write``：``overwrite`` 默认只填空，approved 题的现有
       答案永不被改写。

    绑定本身记在 ``result_json.binds`` 里（原样题号 → question id），因此 ``unknown_numbers``
    里那一项随之消失、``matches`` 里多出一条指向该题的命中——这正是验收要的"绑定后该项消失
    且答案落到指定题"。``status`` 不动：绑定是一次导入内部的子操作，不代表导入重新开始或结束。
    """
    await _get_document_or_404(session, ctx, document_id)
    row = await _get_answer_import_or_404(session, ctx, document_id, import_id)

    question = (
        await session.execute(
            select(Question).where(
                Question.tenant_id == ctx.tenant_id,
                Question.document_id == document_id,
                Question.id == payload.question_id,
            )
        )
    ).scalar_one_or_none()
    if question is None:
        raise NotFoundError()

    accumulation = from_json(row.result_json)
    if find_extracted(accumulation, payload.number) is None:
        raise NotFoundError(
            "该题号不在本次导入已抽取到的答案里",
            number=payload.number.strip(),
        )

    accumulation = with_bind(
        accumulation=accumulation, number=payload.number, question_id=payload.question_id
    )
    row.result_json = to_json(accumulation)

    index = await _load_target_index(session, ctx, document_id)
    assembled = assemble_answer_import_matches(
        questions=list(index.questions),
        section_keys=index.section_keys,
        accumulation=accumulation,
    )
    # 只写这一条绑定对应的命中——其余命中的写库时机是 ``final``，不在绑定动作的职责里。
    # 过滤后只剩一道题，合并是恒等的；照样调一次，好让"写库前必先按题合并"在这条路径上也
    # 是一条无条件的既有事实，而不是一个需要读者自行论证"这里不需要"的省略。
    await _apply_matches(
        session,
        index,
        merge_matches_by_question(
            tuple(match for match in assembled.matches if match.question_id == payload.question_id)
        ),
        overwrite=payload.overwrite,
    )
    return await _build_answer_import_payload(session, ctx, row)
