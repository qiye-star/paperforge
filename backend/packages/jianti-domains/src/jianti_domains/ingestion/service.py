"""三个纯服务函数：整卷识题管道的组装 → 流式解析落库 → 终态对账（risk R1 的修复本体）。

旧系统 `app/api/extract/route.ts`（557 行）把 HTTP 路由与识题业务逻辑焊在一起——
`lib/extraction-queue.ts:496-508` 甚至 `await import()` 这个路由模块、伪造一个
`oai-authenticated-user-id` 请求头，把 HTTP 层当成内部函数调用的 ABI 来用。本模块是这个
问题的唯一修复：三个函数只认 `jianti_domains.ingestion.ports` 的 Protocol
（`ExtractionRepositoryPort`/`ImageCropPort`）与顶层 `jianti_domains.ports`
（`ModelPort`/`StoragePort`），不 import 任何 adapters、不认识 FastAPI、不认识 arq。
以后的 HTTP 路由与 arq 任务都只是这三个函数的两个调用方，彼此不互相调用
（`docs/rebuild/08` 第一节「正确的分层」）。

## 三个函数各自的边界

- `assemble_extraction_request`：读上下文、判幂等、校验并下载页图字节、拼一次性整卷
  多模态请求。**幂等短路必须在下载任何页图字节之前发生**——见函数体注释。
- `run_extraction_stream`：把一次 `ModelPort.stream()` 调用喂给
  `ExtractionStreamParser`，逐个 `meta`/`question`/`done` 事件落库、节流写进度。
  **整卷只调用一次 `model.stream()`**——这正是本阶段存在的理由（旧系统的替代方案是逐页
  调用，是这整个阶段要消灭的错误设计）。
- `reconcile_document`：识题任务跑到终态（成功/失败/需要重试）时**唯一**的写入点——
  旧实现 `lib/extraction-queue.ts` 里四段几乎相同的失败 `UPDATE` 在这里合成一处。

## 已知的、有意为之的设计偏离（供后续任务/评审核对）

1. **`reconcile_document` 比 brief 草稿多一个 `storage: StoragePort` 关键字参数。**
   brief 的函数签名草稿只列了 `repo`/`state`/`failure`，但成功路径的完整设计明确要求
   「`finish_run()` 返回的 `dropped_crop_keys` 需要 `storage.delete_many()` 清理」——
   没有 `storage` 参数这件事在结构上做不到。这里判定后者（成功路径必须能清理孤儿裁剪图）
   是真正的需求，前者（签名草稿）漏列了一个参数，因此把它加回去。
2. **`assemble_extraction_request` 的 `text_layers` 参数类型是 `Mapping[int, str] | None`**
   （brief 原文如此），但 `jianti_domains.ingestion.prompts.build_user_text` 实际要的是
   `Sequence[tuple[int, str]] | None`——本函数在调用前按页码升序转换一次
   （`sorted(text_layers.items())`），不改 `build_user_text` 的既有签名（08b 的两条解析
   路径都要调用它，改了它的调用方不止这一处）。
3. **approved 题目完全跳过 `persist_question`，不只是跳过裁剪。** brief 的「关键用例」
   一节明确写着「第 3 题既不裁剪也不落库（`FakeCropper.calls` 与 `persist_question`
   都没有它）」——教师已经审核通过的内容，重新识别时连一次写调用都不该发生（旧系统
   `status='approved'` 的题目跳过覆盖，这里进一步做成"连写事务都不开"，因为没有任何
   新内容需要落库）。它仍然计入 `state.completed`，否则题号计数与最终对账的
   `question_total` 校验会把这道题算作"缺失"。
4. **`AssetDraft`/`QuestionDraft` 里没有被 Port DTO 显式建模、但落库前必须有值的字段**
   （`asset_id`/裁剪用的 question 作用域 id、`AssetDraft.label` 的默认值、
   `QuestionDraft.bbox`/`variant_payload` 留空、`options` 的 `{key, content}` 字典形状）
   做了保守的具体选择，每处都在对应函数体里有一条注释说明依据；`docs/rebuild/11` 的
   R3（变式内容哈希）要求 `options` 逐字节保留 `[{key,content}]` 的原始键序
   （见 `jianti_adapters/db/models/bank.py::Question.options` 的 `ORDERED_JSON` 注释），
   这里严格按 `key` 在前、`content` 在后的顺序构造。
"""

from __future__ import annotations

import base64
import logging
import time
from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass, field, replace
from datetime import timedelta
from decimal import Decimal
from typing import Any, Final, Literal
from uuid import UUID, uuid4

from jianti_core.errors import (
    ConflictError,
    ExtractionProtocolError,
    PayloadTooLargeError,
    StorageObjectMissingError,
)
from jianti_core.time import now
from jianti_domains.enums import (
    AssetKind,
    AssetRole,
    AssetSource,
    ContentKind,
    DocumentJobStatus,
    DocumentStatus,
    ExtractionAgreement,
    ExtractionRunStatus,
    QuestionType,
    RegionSource,
)
from jianti_domains.ingestion import doc_kind
from jianti_domains.ingestion.crossvalidate import (
    VerifyAction,
    compare_question,
    derive_agreement,
    question_match_key,
)
from jianti_domains.ingestion.degrade import should_degrade_to_vision_single
from jianti_domains.ingestion.loose_images import build_loose_image_drafts
from jianti_domains.ingestion.manifest import VerificationManifest, build_manifest, find_manifest_item
from jianti_domains.ingestion.normalize import normalize_question
from jianti_domains.ingestion.numbering import build_numbering_report, build_verification_report
from jianti_domains.ingestion.parse_result_json import serialize_parsed_question
from jianti_domains.ingestion.ports import (
    AssetDraft,
    ExtractionRepositoryPort,
    ImageCropPort,
    MaterialDraft,
    PercentBox,
    QuestionDraft,
    RegionDraft,
    SourcePage,
    TerminalDecision,
)
from jianti_domains.ingestion.prompts import (
    SYSTEM_PROMPT,
    VERIFY_SYSTEM_PROMPT,
    build_user_text,
    build_verify_user_text,
    page_label,
)
from jianti_domains.ingestion.retry import effective_attempt, retry_delay_seconds, should_pause
from jianti_domains.ingestion.review import ReviewDecision, decide_review
from jianti_domains.ingestion.schema import (
    DiagnosticKind,
    ParsedDocumentMeta,
    ParsedOption,
    ParsedQuestion,
    ParsedSection,
    ParseResult,
    SpanPart,
)
from jianti_domains.ingestion.stream_parser import (
    DoneRecord,
    ExtractionStreamParser,
    ExtraRecord,
    MetaRecord,
    QuestionRecord,
    StreamRecord,
    VerifyRecord,
)
from jianti_domains.model_calls import (
    ModelCallRequest,
    ModelImage,
    ResolvedModelProfile,
    UsageContext,
    UsagePurpose,
)
from jianti_domains.ports import ModelPort, StoragePort
from jianti_domains.storage_keys import LIMITS, Purpose, bucket_for, crop_key, parse_key

#: 跟 `jianti_adapters.models.metering`/`jianti_adapters.storage.validation` 同一套
#: `"jianti.<子系统>"` 命名惯例——本模块是 `jianti_domains` 里第一个需要落日志的文件
#: （`record_usage_safe` 那类"绝不能因为兜底清理失败就打断已经成功的业务路径"场景，
#: 见 `_reconcile_success` 里 `storage.delete_many` 的 try/except）。
logger = logging.getLogger("jianti.ingestion")

# ── 常量 ────────────────────────────────────────────────────────

#: 落进 `extraction_runs.raw_json._pipeline.pipelineVersion`——「整卷一次性请求，
#: 流式解析，逐题落库」这个管道形态的版本标签，供未来诊断/排障区分不同阶段产出的数据。
PIPELINE_VERSION: Final[str] = "whole-document-stream-v3"

#: 08b 第二阶段：清单驱动核实协议——路径 A 主导结构，视觉逐条核实而非自行整卷抽取。
#: 与 `PIPELINE_VERSION` 分开标记，供 `docs/rebuild/16` 的真实基准复测按管道版本
#: 分组对比新旧协议的 both_agree/token 用量，不需要另外查 `diagnostics` 里有没有
#: `manifestSize` 键才能分辨两条管道产出的记录。
PIPELINE_VERSION_VERIFY: Final[str] = "manifest-verify-v1"

#: 单页图片大小上限，直接复用 `storage_keys.LIMITS[Purpose.PAGE].max_bytes`（20MB）——
#: 06 阶段已经把这个数字定为上传时的硬上限，这里不重新声明一个可能漂移的第二份。
_MAX_PAGE_BYTES: Final[int] = LIMITS[Purpose.PAGE].max_bytes

#: 整卷全部页图累计大小上限。120MB 不是某个上传上限的复用值——20MB/页 × 常见卷子页数，
#: 是识题请求体本身的上限，与「单页最多多大」是两个不同维度的约束。
MAX_DOCUMENT_IMAGE_BYTES: Final[int] = 120 * 1024 * 1024

#: 整卷识别请求的输出 token 上限，三种协议统一显式传入，不依赖「不传即不限」这个假设。
#: `ModelCallRequest.max_output_tokens` 的文档字符串写的是「Anthropic Messages 必填、
#: 另两个协议不传即不限」，但真实基准测试（08b，对接 DeepSeek 的 OpenAI Chat Completions
#: 端点）证明这个假设不成立：不传 `max_tokens` 时，第三方 OpenAI 兼容网关会套用它自己的
#: 隐含默认值（远小于一整份 65 道题的卷子需要的输出量），导致 JSON 在题目中途被截断——
#: `stream_parser.py` 检测到未闭合的 JSON 对象直接抛 `ExtractionProtocolError`。整卷
#: 一次性输出本来就可能很大，三种协议在这条调用上统一显式给足配额，不留给「协议默认」
#: 猜测的空间。与 `model_calls.ANTHROPIC_DEFAULT_MAX_TOKENS` 取同一个值。
_EXTRACTION_MAX_OUTPUT_TOKENS: Final[int] = 32_768

#: 进度写入的节流窗口（秒）——模型每收到几个 token 就可能吐一个 delta，
#: 没有节流会把 `write_progress`（真实实现里是一次 DB UPDATE + Redis 发布）打爆。
_PROGRESS_THROTTLE_SECONDS: Final[float] = 1.0

_MEDIA_TYPE_BY_EXTENSION: Final[dict[str, str]] = {
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "png": "image/png",
    "webp": "image/webp",
}


def extraction_idempotency_key(document_id: UUID) -> str:
    """整卷识题请求的幂等键。``page:1`` 是历史形状的残留（旧系统按页发请求时以页码

    区分幂等键）——新管道虽然整卷只发一次请求，但沿用同一个键模板可以让
    `extraction_runs` 表在两套管道并存期间的记录形状保持一致，不需要额外的迁移。
    """
    return f"{document_id}:page:1:extract-v4"


# ── ExtractionState：本模块唯一的可变 dataclass ──────────────────


@dataclass(slots=True)
class ExtractionState:
    """一次识题任务从「请求已组装」到「流式解析结束」全程携带的可变状态。

    整个 `jianti_domains` 领域层的惯例是 `@dataclass(frozen=True, slots=True)` 值对象——
    这是唯一的例外：流式解析必须逐个事件地累积 `completed`/`sections`/`section_ids` 等,
    做成不可变值对象只会逼着调用方在每个事件之后手写一次「整体替换成新实例」，不会让
    代码更安全，只会更啰嗦。
    """

    tenant_id: UUID
    document_id: UUID
    run_id: UUID
    attempt: int
    idempotency_key: str
    pages: tuple[SourcePage, ...]
    #: `(section_id, number)` 复合键集合——已经处于 approved 状态的题目，见
    #: `ExtractionContext.approved_keys` 的 docstring。
    approved_keys: frozenset[tuple[UUID, str]]
    allowed_tags: tuple[str, ...]
    #: `page_number -> 原始页图字节`，在 `assemble_extraction_request` 组装请求时一次性
    #: 下载填充，`run_extraction_stream` 裁剪题图时直接复用，不重新访问 `StoragePort`。
    page_bytes: dict[int, bytes] = field(default_factory=dict)
    sections: tuple[ParsedSection, ...] = ()
    #: `label -> document_sections.id`，来自 `meta` 事件触发的 `ensure_sections()`，
    #: 以及后续 `question` 事件里遇到未声明过的新节时追加的调用。
    section_ids: dict[str, UUID] = field(default_factory=dict)
    question_total: int | None = None
    received_done: bool = False
    document_meta: ParsedDocumentMeta = field(default_factory=ParsedDocumentMeta)
    #: `(section_label, number) -> 已成功处理的题目`——键使用节**标签**而不是节 id，
    #: 因为 `numbering.build_numbering_report` 按 `ParsedSection.label` 分桶。
    completed: dict[tuple[str, str], ParsedQuestion] = field(default_factory=dict)
    #: 每道 `question` 事件的原始未归一化 dict，供未来诊断/回放使用；
    #: 不参与本模块任何一个判定分支。
    raw_questions: list[Mapping[str, Any]] = field(default_factory=list)
    last_activity_monotonic: float = 0.0
    #: 路径 A 对整份文档的完整解析结果——`None` 表示没有可用的路径 A 结果（教师还没
    #: 上传，或 `assemble_extraction_request` 用 `degrade.should_degrade_to_vision_single`
    #: 判定应当降级），`_handle_question` 据此恒短路成 `ExtractionAgreement.VISION_SINGLE`，
    #: 与 08 阶段现状完全一致（docs/rebuild/08b 的「回退方案」）。
    text_result: ParseResult | None = None
    #: `question_match_key() -> ParsedQuestion`——`text_result.questions` 建一次索引，
    #: `_handle_question` 每道视觉题都要查一次，不能每次线性扫描。`text_result is None`
    #: 时恒为空字典。
    text_questions_by_key: dict[tuple[str, str], ParsedQuestion] = field(default_factory=dict)
    #: 路径 A 报了 `swallowed_question` 的题（`question_match_key`）——两路一致也不自动入库，见
    #: `review.decide_review` 的 `text_flagged`。
    flagged_text_keys: frozenset[tuple[str, str]] = frozenset()
    #: 已经被某道视觉题匹配走的路径 A 题目键——`text_questions_by_key` 里剩下没进这个
    #: 集合的题目就是"纯文字题"（text_only：路径 A 找到了，但视觉的流里从未发出对应的
    #: question 事件），由 `_ingest_text_only_questions` 在 `done` 事件时补一趟落库。
    matched_text_keys: set[tuple[str, str]] = field(default_factory=set)
    #: 纯文字题的落库记录——**故意不并入 `completed`**：`_reconcile_success` 用
    #: `completed` 对账视觉自己的 `questionCount` 自洽性（`build_numbering_report` 的
    #: `accepted_total != declared_total` 检查），文字题从未被模型数进那个自报总数，
    #: 混进 `completed` 会让这条自洽性检查对着一个模型自己都不知道的数字产生误判。
    #: `keep`（`finish_run()` 的入参）需要合并这两个字典的键，才能不被当成"未保留"删掉。
    text_only_completed: dict[tuple[str, str], ParsedQuestion] = field(default_factory=dict)
    #: 本次识别判定出的文档类型——`None` 表示降级/路径 A 不可用，与 08 阶段现状一致；
    #: 由 `assemble_extraction_request` 用 `doc_kind.detect_content_kind()` 算出，
    #: `_handle_meta` 落库进 `documents.content_kind`。
    content_kind: ContentKind | None = None
    #: 08b 第二阶段：这次识别走的是哪套协议——`"legacy"`（整卷自行分节/自报总数，
    #: 08 阶段现状与路径 A 不可用时的降级实现）还是 `"verify"`（清单驱动核实，见
    #: `assemble_extraction_request` 按配置开关与 `text_result` 是否可用决定）。
    #: `_handle_record` 不按这个字段分流事件类型本身（事件类型已经由
    #: `StreamRecord` 的具体子类决定，两套协议在事件层面互不出现）——这个字段只供
    #: `_reconcile_success` 决定终态对账走 `build_numbering_report` 还是
    #: `build_verification_report`。
    protocol: Literal["verify", "legacy"] = "legacy"
    #: `protocol == "verify"` 时非空——`assemble_extraction_request` 用路径 A 的
    #: `text_result` 构造的核实清单，`_handle_verify` 据此把 `manifestId` 解析回
    #: 一道具体的题目。
    manifest: VerificationManifest | None = None
    #: 每个 `verify` 事件的 `(manifest_id, action)` 原样按到达顺序累积，`_reconcile_
    #: success` 结束时一次性交给 `build_verification_report()` 做完整性校验（未知
    #: id、重复回应）——校验逻辑集中在那一个函数里，这里只负责收集，不重复实现。
    verify_responses: list[tuple[str, VerifyAction]] = field(default_factory=list)
    #: `extra` 事件的计数——`build_verification_report()` 只需要知道数量（供"清单
    #: 是空的、但视觉上报了 extra"这种情形判定为"仍有实质产出"），具体内容已经在
    #: `_handle_extra` 里落库，不需要在这里重复保留一份。
    extra_count: int = 0

    @property
    def completed_markers(self) -> list[dict[str, str]]:
        """写进 `document_jobs.completed_question_numbers` 的形状——

        带节标签，不是旧系统的扁平字符串数组（题号只在节内唯一，扁平集合会让跨节同号
        互相吞掉进度计数）。合并 `completed`（视觉识别）与 `text_only_completed`
        （纯文字题）两个字典的键——这里只是"给教师看的进度标记"，不是
        `build_numbering_report` 用的自洽性数据，两类题目都该被看见。
        """
        return [{"section": s, "number": n} for (s, n) in (*self.completed, *self.text_only_completed)]


# ── assemble_extraction_request ──────────────────────────────────


@dataclass(frozen=True, slots=True)
class AssembledExtraction:
    """`assemble_extraction_request` 的「需要真的发一次模型调用」分支。"""

    request: ModelCallRequest
    state: ExtractionState


@dataclass(frozen=True, slots=True)
class IdempotentReplay:
    """`assemble_extraction_request` 的「此前已经跑完，直接复用旧结果」分支。

    命中这个分支时**没有下载过任何页图字节、没有花任何模型调用的钱**——见函数体注释。
    """

    run_id: UUID
    provider: str
    model: str


#: 调用方（HTTP 路由 / arq 任务）各自写一次 `isinstance` 收窄，见两个分支各自的 docstring。
ExtractionPlan = AssembledExtraction | IdempotentReplay


def _flatten_text_layer(raw: Mapping[str, Any] | None) -> str:
    """``Page.text_layer`` 的线上格式约定：``{"text": "这一页阅读顺序重建后的纯文本"}``。

    阅读顺序重建（分栏检测、页眉页脚剔除）是前端 ``readingOrder.ts`` 的职责——这一列
    存的已经是重建完的结果，不是 pdf.js ``getTextContent()`` 的原始 items 数组，后端
    不需要（也没有能力）重新排序。``raw`` 为 ``None``/缺少 ``text`` 键时返回空字符串，
    调用方（`assemble_extraction_request`）据此判定这一页没有可用的文字层。
    """
    if raw is None:
        return ""
    text = raw.get("text", "")
    return text if isinstance(text, str) else ""


def _flatten_image_hypotheses(raw: Mapping[str, Any] | None) -> list[str]:
    """``Page.image_hypotheses`` 的线上格式约定：``{"hints": ["候选区域的自然语言描述", ...]}``

    ——``groupOptions.ts`` 归组假设的人类可读摘要，直接喂给 ``build_user_text`` 的
    ``image_hypotheses: Sequence[str]`` 参数（模型读文本提示，不是结构化数据）。
    """
    if raw is None:
        return []
    hints = raw.get("hints", [])
    return [str(h) for h in hints] if isinstance(hints, list) else []


async def assemble_extraction_request(
    *,
    repo: ExtractionRepositoryPort,
    storage: StoragePort,
    profile: ResolvedModelProfile,
    file_name: str | None = None,
    verify_protocol_enabled: bool = False,
) -> ExtractionPlan:
    """读上下文 → 幂等短路 → 校验并下载页图字节 → 拼整卷多模态请求 → 激活一次 run。

    08b 起，``text_layers``/``image_hypotheses``（喂给视觉提示词的辅助信息）与
    ``content_kind``/``text_questions_by_key``（交叉校验用）全部从 ``ctx.pages``/
    ``ctx.text_parse_result`` 在这里派生，不再是调用方显式传入的参数——`_run_claimed`
    已经在调用本函数之前 load 过一次 `ExtractionContext`（见该函数自己的说明），这里
    不需要为了"调用方要不要重复取数"这件事而让签名多背两个参数。**服务端不信任前端
    已经做过的降级判断**：即使 ``ctx.text_parse_result`` 非空，仍然用
    ``degrade.should_degrade_to_vision_single()`` 按这次实际拿到的全文文字重新校验一遍，
    不通过就照样当作没有路径 A 结果——这是"降级判定必须是纯函数、可重复"这条设计的
    直接后果，不能因为上传方已经算过一次就跳过。

    08b 第二阶段：``verify_protocol_enabled`` 是配置开关（调用方从
    ``jianti_core.config.settings`` 读出后显式传入——领域层不直接读全局配置单例，
    见 `jianti_worker/tasks/extraction.py::_run_claimed` 的调用点），默认 `False`。
    只有开关打开**且**这次实际拿到可用的路径 A 结果（``text_result is not None``，
    即前面那次服务端降级复核也通过了）时，才真的切到清单驱动核实协议；任何一个条件
    不满足都照旧走整卷自行分节/自报总数的旧协议——两条协议的选择只在这一处判断，
    下游的 `_handle_record`/`_reconcile_success` 只是分别响应"这次实际收到了哪些
    事件"，不重复做一遍这个判断。
    """
    ctx = await repo.load_context()

    # 幂等短路必须在这里发生——在读取任何一页的 stat()/get_bytes() 之前。命中幂等键时
    # 这次调用没有产生任何存储读流量，也没有花一分钱模型调用的成本（验收用例明确要求
    # `ScriptedModel.calls == []`）。
    idempotency_key = extraction_idempotency_key(ctx.document_id)
    existing = await repo.find_completed_run(idempotency_key)
    if existing is not None:
        return IdempotentReplay(run_id=existing.run_id, provider=existing.provider, model=existing.model)

    sorted_pages = tuple(sorted(ctx.pages, key=lambda page: page.page_number))

    page_bytes: dict[int, bytes] = {}
    model_images: list[ModelImage] = []
    total_bytes = 0
    for page in sorted_pages:
        parsed_key = parse_key(page.storage_key)
        bucket = bucket_for(parsed_key, tenant_id=ctx.tenant_id)

        # `StoragePort.get_bytes(max_bytes=...)` 是**截断**不是拒绝（真实 MinIO 实现里
        # `effective_length = length if length is not None else max_bytes`）——25MB 的页图
        # 传 `max_bytes=20MB` 只会截断出前 20MB 字节静默发给模型，不会抛异常。所以大小
        # 校验必须先用 `stat()`（只读元数据，不搬运任何字节）判断，绝不能靠 `get_bytes`
        # 的返回值长度反推「是不是超限」。
        stat = await storage.stat(page.storage_key, bucket=bucket)
        # 终审复核 T8 Finding 4：``stat() is None``（存储对象压根不在——悬挂的 pages 行，
        # 或者一次瞬时读失败）与"对象在、但超过单页上限"是两件完全不同的事，此前被合并
        # 进同一条 PayloadTooLargeError，对前者给出"图片超过大小上限"这个事实上错误的
        # 诊断，还顺带把它标成不可重试（PayloadTooLargeError.retryable=False），让一次
        # 可能自愈的存储抖动直接烧掉一次终态。拆成两支，措辞与可重试性各自说实话。
        if stat is None:
            raise StorageObjectMissingError(
                f"第 {page.page_number} 页图片的存储对象缺失，无法读取",
                page_number=page.page_number,
                storage_key=page.storage_key,
            )
        if stat.size > _MAX_PAGE_BYTES:
            raise PayloadTooLargeError(
                f"第 {page.page_number} 页图片超过单页 {_MAX_PAGE_BYTES // (1024 * 1024)}MB 上限",
                page_number=page.page_number,
            )
        total_bytes += stat.size
        if total_bytes > MAX_DOCUMENT_IMAGE_BYTES:
            raise PayloadTooLargeError(
                f"整卷图片累计大小超过 {MAX_DOCUMENT_IMAGE_BYTES // (1024 * 1024)}MB 上限",
                document_id=str(ctx.document_id),
                page_number=page.page_number,
            )

        data = await storage.get_bytes(page.storage_key, bucket=bucket, max_bytes=_MAX_PAGE_BYTES)
        page_bytes[page.page_number] = data
        model_images.append(
            ModelImage(
                label=page_label(page.page_number),
                media_type=_MEDIA_TYPE_BY_EXTENSION.get(parsed_key.extension, "image/jpeg"),
                data_base64=base64.b64encode(data).decode("ascii"),
            )
        )

    # 08b：从 ctx.pages 派生 text_layers/image_hypotheses，并对 ctx.text_parse_result
    # 做一次服务端降级复核——见函数 docstring。
    text_layers_by_page = {
        page.page_number: flattened
        for page in sorted_pages
        if (flattened := _flatten_text_layer(page.text_layer))
    }
    joined_text = "".join(text_layers_by_page.values())
    image_hypotheses_flat = [
        hint
        for page in sorted_pages
        for hint in _flatten_image_hypotheses(page.image_hypotheses)
    ]

    text_result = ctx.text_parse_result
    if text_result is not None and should_degrade_to_vision_single(
        text=joined_text, page_count=len(sorted_pages), question_count=len(text_result.questions)
    ):
        text_result = None

    content_kind = (
        doc_kind.detect_content_kind(joined_text, len(text_result.questions))
        if text_result is not None
        else None
    )
    text_questions_by_key = (
        {question_match_key(q.section_label, q.number): q for q in text_result.questions}
        if text_result is not None
        else {}
    )
    flagged_text_keys = (
        frozenset(
            question_match_key(d.section_label, d.number)
            for d in text_result.diagnostics
            if d.kind is DiagnosticKind.SWALLOWED_QUESTION and d.number is not None
        )
        if text_result is not None
        else frozenset()
    )

    # 08b 第二阶段：只有开关打开且这次真的有可用的路径 A 结果，才切到清单驱动核实
    # 协议——见函数 docstring 关于两个条件的说明。
    manifest = build_manifest(text_result) if verify_protocol_enabled and text_result is not None else None

    if manifest is not None:
        system_prompt = VERIFY_SYSTEM_PROMPT
        user_text = build_verify_user_text(
            file_name=file_name or ctx.document_name,
            page_count=len(sorted_pages),
            page_sizes=[(page.page_number, page.width, page.height) for page in sorted_pages],
            manifest_items=manifest.items,
        )
    else:
        system_prompt = SYSTEM_PROMPT
        user_text = build_user_text(
            file_name=file_name or ctx.document_name,
            page_count=len(sorted_pages),
            page_sizes=[(page.page_number, page.width, page.height) for page in sorted_pages],
            # `build_user_text` 要的是 `Sequence[tuple[int, str]] | None`，不是
            # `Mapping[int, str]`——这个函数自己的参数类型是 Mapping（见模块 docstring
            # 「已知的设计偏离」第 2 条），这里按页码升序转换一次。
            text_layers=tuple(sorted(text_layers_by_page.items())) if text_layers_by_page else None,
            image_hypotheses=tuple(image_hypotheses_flat),
        )

    request = ModelCallRequest(
        profile=profile,
        system=system_prompt,
        text=user_text,
        images=tuple(model_images),
        meter=UsageContext(
            purpose=UsagePurpose.PAGE_EXTRACTION,
            document_id=ctx.document_id,
            page_count=len(sorted_pages),
        ),
        max_output_tokens=_EXTRACTION_MAX_OUTPUT_TOKENS,
    )

    active = await repo.activate_run(
        idempotency_key=idempotency_key,
        page_id=sorted_pages[0].id if sorted_pages else None,
        page_number=1,
        profile_id=profile.profile_id,
        provider=str(profile.protocol),
        model=profile.model,
    )

    # 08b 第二阶段：verify 协议没有 meta 事件，节结构与"总题数"在这里一次性确定——
    # 不像旧协议那样等视觉自己的 meta 事件才 ensure_sections()/写 write_stream_meta()。
    # `text_result` 在 `manifest is not None` 时必然非空（构造 manifest 的前提就是
    # 它非空），这里再判一次只是给类型检查一个交代。
    sections: tuple[ParsedSection, ...] = ()
    section_ids: dict[str, UUID] = {}
    question_total: int | None = None
    if manifest is not None and text_result is not None:
        sections = text_result.sections
        section_ids = dict(await repo.ensure_sections(sections))
        question_total = len(manifest.items)
        await repo.write_stream_meta(
            question_total=question_total, meta=ParsedDocumentMeta(), content_kind=content_kind
        )

    state = ExtractionState(
        tenant_id=ctx.tenant_id,
        document_id=ctx.document_id,
        run_id=active.run_id,
        attempt=active.attempt,
        idempotency_key=idempotency_key,
        pages=sorted_pages,
        approved_keys=ctx.approved_keys,
        allowed_tags=ctx.allowed_tags,
        page_bytes=page_bytes,
        sections=sections,
        section_ids=section_ids,
        question_total=question_total,
        text_result=text_result,
        text_questions_by_key=text_questions_by_key,
        flagged_text_keys=flagged_text_keys,
        content_kind=content_kind,
        protocol="verify" if manifest is not None else "legacy",
        manifest=manifest,
    )
    return AssembledExtraction(request=request, state=state)


def _review_decision(
    state: ExtractionState, agreement: ExtractionAgreement, question: ParsedQuestion
) -> ReviewDecision:
    """``decide_review`` 加上 10d 的两个收紧条件——两者都只能从这次识别的上下文里取
    （文档类型、路径 A 的诊断）。"""
    return decide_review(
        agreement,
        question,
        answer_required=state.content_kind is ContentKind.WITH_ANSWERS,
        text_flagged=question_match_key(question.section_label, question.number) in state.flagged_text_keys,
    )


# ── run_extraction_stream ────────────────────────────────────────


async def run_extraction_stream(
    plan: AssembledExtraction,
    *,
    model: ModelPort,
    repo: ExtractionRepositoryPort,
    storage: StoragePort,
    cropper: ImageCropPort,
) -> ExtractionState:
    """把**恰好一次** ``model.stream()`` 调用喂给流式解析器，逐个事件落库、节流写进度。

    整卷一次请求是本阶段存在的唯一理由（`docs/rebuild/08` 风险 R1）——旧系统的替代方案
    是逐页调用模型，会丢失跨页关联（例如第 5 页的答案对应第 1 页的题目）。这个函数从头
    到尾只有一处 `async for delta in model.stream(...)`，不会因为页数或题目数增加而发起
    第二次模型调用。
    """
    state = plan.state
    parser = ExtractionStreamParser()

    async for delta in model.stream(plan.request):
        if not delta.text:
            continue
        for record in parser.push(delta.text):
            await _handle_record(record, state=state, repo=repo, storage=storage, cropper=cropper)

        # 进度节流：不管这次 delta 有没有产出完整事件，都可能触发一次进度写入——
        # 50 个连续小 delta 在 1 秒内应当只换来 1 次 `write_progress`。
        moment = time.monotonic()
        if moment - state.last_activity_monotonic >= _PROGRESS_THROTTLE_SECONDS:
            total = state.question_total if state.question_total is not None else "?"
            await repo.write_progress(
                phase="receiving", message=f"已识别 {len(state.completed)}/{total} 题"
            )
            state.last_activity_monotonic = moment

    for record in parser.finish():
        await _handle_record(record, state=state, repo=repo, storage=storage, cropper=cropper)

    await repo.write_progress(phase="finalizing", message="整卷解析完成，正在核对题号与题量")
    return state


async def _handle_record(
    record: StreamRecord,
    *,
    state: ExtractionState,
    repo: ExtractionRepositoryPort,
    storage: StoragePort,
    cropper: ImageCropPort,
) -> None:
    if isinstance(record, MetaRecord):
        await _handle_meta(record, state=state, repo=repo)
        return
    if isinstance(record, QuestionRecord):
        await _handle_question(record, state=state, repo=repo, storage=storage, cropper=cropper)
        return
    if isinstance(record, VerifyRecord):
        await _handle_verify(record, state=state, repo=repo, storage=storage, cropper=cropper)
        return
    if isinstance(record, ExtraRecord):
        await _handle_extra(record, state=state, repo=repo, storage=storage, cropper=cropper)
        return
    if isinstance(record, DoneRecord):
        if state.received_done:
            raise ExtractionProtocolError("模型重复发送 done 事件")
        state.received_done = True
        await _ingest_text_only_questions(state, repo=repo, storage=storage, cropper=cropper)
        await _persist_materials(state, repo=repo)
        await _persist_loose_images(state, repo=repo)
        return
    raise AssertionError(f"未知的 StreamRecord 变体：{record!r}")  # pragma: no cover


async def _persist_materials(state: ExtractionState, *, repo: ExtractionRepositoryPort) -> None:
    """docs/rebuild/10d §三：路径 A 认出的共用材料落库，并挂上成员题。

    放在 ``done`` 之后、``_ingest_text_only_questions`` 之后：这时本次识别的全部题目（视觉的与
    纯文字的）都已落库，按 (节, 题号) 挂成员不会落空。没有路径 A 结果（扫描件、降级）时**不调用**——
    这次没有材料信息，不能因此抹掉上一次识别出的材料；有结果但一则材料都没有时照样调用，清掉上一次
    的自动材料。节名解析不到（旧协议下两路节名对不上）的材料跳过。
    """
    if state.text_result is None:
        return
    drafts: list[MaterialDraft] = []
    ordinal_by_section: dict[UUID, int] = {}
    for material in state.text_result.materials:
        section_id = state.section_ids.get(material.section_label)
        if section_id is None:
            continue
        ordinal_by_section[section_id] = ordinal_by_section.get(section_id, 0) + 1
        drafts.append(
            MaterialDraft(
                section_id=section_id,
                ordinal=ordinal_by_section[section_id],
                content=material.content,
                page_number=material.page_number,
                regions=tuple(
                    {"pageNumber": span.page_number, "bbox": dict(span.bbox)}
                    for span in material.spans
                    if span.part is SpanPart.QUESTION
                ),
                member_numbers=material.member_numbers,
                origin=material.origin,
            )
        )
    await repo.replace_materials(drafts)


async def _persist_loose_images(state: ExtractionState, *, repo: ExtractionRepositoryPort) -> None:
    """docs/rebuild/10e §2.2：路径 A 判成空档的图落成待绑定图片（与 10d 的材料同一时机、同一口径）。

    放在材料之后：这时本次识别的全部题目都已落库，仓储按 (节, 题号) 解析候选题不会落空。没有路径 A
    结果（扫描件、降级）时**不调用**——这次没有空档信息，不能因此抹掉上一次的待绑定图片；有结果但一张
    空档图都没有时照样调用，清掉上一次还是 ``pending`` 的（教师已经处理过的保留，见仓储）。
    """
    if state.text_result is None:
        return
    drafts = build_loose_image_drafts(
        state.text_result.loose_images, section_ids=state.section_ids, pages=state.pages
    )
    await repo.replace_loose_images(drafts)


async def _ingest_text_only_questions(
    state: ExtractionState, *, repo: ExtractionRepositoryPort, storage: StoragePort, cropper: ImageCropPort
) -> None:
    """路径 A 找到、但视觉的流里从未发出对应 `question` 事件的题目（``text_only``）。

    `_handle_question` 完全由视觉事件驱动，这类题目没有任何代码路径会落库——这里在
    收到 `done` 事件时补一趟：直接用路径 A 自己的解析结果构造草稿，`agreement` 恒为
    `TEXT_ONLY`（`decide_review()` 据此恒判定 `PENDING`/`needs_human_review=True`，
    与其余"不一致"情形同一归宿）。裁剪题图复用 `state.page_bytes`——页面字节这时候
    早就全部下载完毕，与 `_handle_question` 走的是同一个 `_crop_question_assets`。

    放在 `done` 事件而不是 `reconcile_document`/`_reconcile_success` 里做，是因为只有
    这里能拿到 `cropper`——`reconcile_document` 的公开签名没有这个参数（它的职责是
    任务终态对账，从设计上就不需要裁剪能力），临时加一个参数只为了这一处用途，不如
    把这段逻辑放在已经有完整依赖的地方。
    """
    if state.text_result is None:
        return
    remaining_keys = state.text_questions_by_key.keys() - state.matched_text_keys
    for key in remaining_keys:
        question = state.text_questions_by_key[key]
        completed_key = (question.section_label, question.number)
        if completed_key in state.completed or completed_key in state.text_only_completed:
            # 结构上不应该发生：matched_text_keys 已经排除了每一个被视觉题匹配过的键，
            # 且每个 key 在 remaining_keys 里只出现一次。留作防御性跳过，不重复落库。
            continue

        section_id = state.section_ids.get(question.section_label)
        if section_id is None:
            # 视觉从未声明过这个节（meta 事件的 sections 数组里没有它）——照抄
            # `_resolve_section`（normalize.py）新建节的方式：优先用路径 A 自己给出的
            # `ParsedSection`（带 subject/is_question_section 等真实信息），找不到时
            # 才退化成一个只有 ordinal/label 的最小节。
            next_ordinal = max((s.ordinal for s in state.sections), default=0) + 1
            text_section = next(
                (s for s in state.text_result.sections if s.label == question.section_label), None
            )
            if text_section is None:
                new_section = ParsedSection(ordinal=next_ordinal, label=question.section_label)
            elif any(s.ordinal == text_section.ordinal for s in state.sections):
                # `ensure_sections` 按 (document_id, ordinal) upsert——沿用路径 A 的序号会把视觉
                # 那一节的 label/subject 覆盖掉（真实卷实测：两路各自给节起名，「第二部分 语文
                # 选择题」被改写成路径 A 推断的「第2节（结构推断）」、学科清空）。序号被占就排到末尾。
                new_section = replace(text_section, ordinal=next_ordinal)
            else:
                new_section = text_section
            new_ids = await repo.ensure_sections([new_section])
            state.section_ids = {**state.section_ids, **new_ids}
            state.sections = (*state.sections, new_section)
            section_id = state.section_ids[question.section_label]

        if (section_id, question.number) in state.approved_keys:
            # 与 `_handle_question` 同一条规则：教师已经审核通过的内容优先于任何
            # 重新识别的结果，连写事务都不该开。
            state.text_only_completed[completed_key] = question
            continue

        written_crop_keys: list[str] = []
        try:
            assets = await _crop_question_assets(
                question, state=state, storage=storage, cropper=cropper, written_crop_keys=written_crop_keys
            )
            decision = _review_decision(state, ExtractionAgreement.TEXT_ONLY, question)
            draft = QuestionDraft(
                section_id=section_id,
                number=question.number,
                type=question.type,
                stem=question.stem,
                options=tuple(_option_payload(option) for option in question.options),
                answer=question.answer,
                analysis=question.analysis,
                answer_status=decision.answer_status,
                page_number=question.page_number,
                bbox={},
                status=decision.status,
                needs_human_review=decision.needs_human_review,
                confidence=question.confidence,
                score=Decimal(str(question.score)) if question.score is not None else Decimal("0"),
                tags=question.tags,
                assets=tuple(assets),
                agreement=ExtractionAgreement.TEXT_ONLY,
                # 没有视觉内容——这道题视觉的流里从未发出过，vision_variant_payload
                # 留 None（persist_question 据此不写 source=vision 那一行）。
                vision_variant_payload=None,
                text_variant_payload=serialize_parsed_question(question),
                answer_source=question.answer_source,
                regions=_auto_regions(question, state.pages),
            )
            new_marker = {"section": question.section_label, "number": question.number}
            completed_markers = [*state.completed_markers, new_marker]
            await repo.persist_question(draft, completed=completed_markers)
        except Exception:
            if written_crop_keys:
                bucket = bucket_for(parse_key(written_crop_keys[0]), tenant_id=state.tenant_id)
                await storage.delete_many(written_crop_keys, bucket=bucket)
            raise

        state.text_only_completed[completed_key] = question


async def _handle_meta(record: MetaRecord, *, state: ExtractionState, repo: ExtractionRepositoryPort) -> None:
    if state.question_total is not None:
        raise ExtractionProtocolError("模型重复发送 meta 事件")
    state.question_total = record.question_count
    state.sections = record.sections
    state.document_meta = _normalize_document_meta(record.document_meta)
    state.section_ids = dict(await repo.ensure_sections(record.sections))
    await repo.write_stream_meta(
        question_total=record.question_count, meta=state.document_meta, content_kind=state.content_kind
    )


async def _handle_question(
    record: QuestionRecord,
    *,
    state: ExtractionState,
    repo: ExtractionRepositoryPort,
    storage: StoragePort,
    cropper: ImageCropPort,
) -> None:
    if state.question_total is None:
        raise ExtractionProtocolError("question 事件出现在 meta 事件之前")
    if state.received_done:
        raise ExtractionProtocolError("question 事件出现在 done 事件之后")

    state.raw_questions.append(record.question)

    # `normalize_question` 的 `sections` 参数就地可变——找不到 `sectionLabel` 对应的节时
    # 会在这个 list 末尾追加一个新节。用长度差判断是否真的追加了新节，只对新增的那部分
    # 调 `ensure_sections`（已声明过的节不需要重复请求）。
    sections_list = list(state.sections)
    question, _diagnostics = normalize_question(
        record.question,
        sections=sections_list,
        page_count=len(state.pages),
        allowed_tags=state.allowed_tags,
    )
    if len(sections_list) > len(state.sections):
        new_ids = await repo.ensure_sections(sections_list[len(state.sections) :])
        state.section_ids = {**state.section_ids, **new_ids}
    state.sections = tuple(sections_list)

    completed_key = (question.section_label, question.number)
    if completed_key in state.completed:
        raise ExtractionProtocolError(
            f"节「{question.section_label}」内题号 {question.number} 重复",
            section=question.section_label,
            number=question.number,
        )
    if len(state.completed) + 1 > state.question_total:
        raise ExtractionProtocolError(
            "模型输出的题目数量超过 meta 事件自报的 questionCount",
            question_total=state.question_total,
        )

    section_id = state.section_ids.get(question.section_label)
    if section_id is None:
        # 结构上不应该发生：`_resolve_section` 保证了 `question.section_label` 一定在
        # `sections_list` 里，而上面已经对新增节调用过 `ensure_sections`。留作防御性断言。
        raise ExtractionProtocolError(f"无法解析节「{question.section_label}」对应的 section_id")

    if (section_id, question.number) in state.approved_keys:
        # approved 题目连一次写事务都不开——教师的审核结果永远优先于模型重新识别的输出，
        # 没有任何新内容需要落库或裁剪（见模块 docstring「已知的设计偏离」第 3 条）。
        # 仍然计入 `state.completed`，否则最终的题号/数量对账会把它算成缺失。
        state.completed[completed_key] = question
        return

    # 声明在 try 块之前、传引用给 `_crop_question_assets`——裁剪循环内部每写出一个
    # 对象就立刻 append，所以即使这道题的裁剪在中途（例如 3 张图里的第 3 张）失败，
    # 这个列表也已经拿到前两张成功写出的 key，不会因为异常从 `_crop_question_assets`
    # 内部抛出、函数根本没跑到 `return` 语句而把它们弄丢。之前的实现把裁剪调用放在
    # try 块外面，一道题只要不是"裁剪全部成功、只有 persist_question 失败"这一种
    # 情形，就完全没有回滚——这是本轮修复的 Finding 3。
    written_crop_keys: list[str] = []
    try:
        assets = await _crop_question_assets(
            question, state=state, storage=storage, cropper=cropper, written_crop_keys=written_crop_keys
        )

        # 08b：在路径 A 的题目集合里找这道视觉题的对应项。找到就标记为"已匹配"——
        # `_reconcile_success` 结束时，`text_questions_by_key` 里剩下没被标记过的题目
        # 就是"纯文字题"（text_only），需要单独补一条落库（见该函数）。
        text_key = question_match_key(question.section_label, question.number)
        text_question = state.text_questions_by_key.get(text_key)
        if text_question is not None:
            state.matched_text_keys.add(text_key)

        if state.text_result is None:
            agreement = ExtractionAgreement.VISION_SINGLE
            field_diff: list[dict[str, Any]] | None = None
            answer_source = None
        else:
            # `assemble_extraction_request` 把 content_kind 与 text_result 一起算出来，
            # 两者要么同时为空要么同时非空（见该函数），这里的 or 只是给类型检查一个
            # 交代，真正走到这个分支时 content_kind 恒非 None。
            comparison = compare_question(
                text_question, question, content_kind=state.content_kind or ContentKind.WITH_ANSWERS
            )
            agreement = comparison.agreement
            field_diff = [
                {
                    "field": diff.field,
                    "textValue": diff.text_value,
                    "visionValue": diff.vision_value,
                    "similarity": diff.similarity,
                    "suspicious": diff.suspicious,
                }
                for diff in comparison.field_diffs
            ] or None
            answer_source = comparison.answer_source

        decision = _review_decision(state, agreement, question)
        draft = QuestionDraft(
            section_id=section_id,
            number=question.number,
            type=question.type,
            stem=question.stem,
            options=tuple(_option_payload(option) for option in question.options),
            answer=question.answer,
            analysis=question.analysis,
            answer_status=decision.answer_status,
            page_number=question.page_number,
            # 提示词明确禁止模型输出题目整体范围（`prompts.py` 的「不要输出题目整体范围...
            # 也不要输出 regions」）——08 阶段没有任何来源能填出一个有意义的整体 bbox，
            # 留空对象是唯一诚实的默认值；教师需要时通过「重新识别单题」手工框选。
            bbox={},
            status=decision.status,
            needs_human_review=decision.needs_human_review,
            confidence=question.confidence,
            score=Decimal(str(question.score)) if question.score is not None else Decimal("0"),
            tags=question.tags,
            assets=tuple(assets),
            vision_variant_payload=serialize_parsed_question(question),
            text_variant_payload=(
                serialize_parsed_question(text_question) if text_question is not None else None
            ),
            agreement=agreement,
            field_diff=field_diff,
            answer_source=answer_source,
            # 有文字侧位置就用它（确定性，auto_text）；否则退到视觉给的粗略纵向范围（D5，auto_vision）。
            regions=(
                _auto_regions(text_question, state.pages)
                or _auto_regions(question, state.pages, RegionSource.AUTO_VISION)
            ),
        )

        new_marker = {"section": question.section_label, "number": question.number}
        completed_markers = [*state.completed_markers, new_marker]
        await repo.persist_question(draft, completed=completed_markers)
    except Exception:
        # 裁剪中途失败、或裁剪全部成功但 persist_question 失败（租约丢失等）：不管是
        # 哪一种，这道题这次都没有真的落库，已经写出的裁剪图字节必须一并撤销，否则会在
        # 对象存储里留下没有任何行引用的孤儿（直到 `UPLOAD_GRACE_HOURS` 宽限期之后才会
        # 被 GC 回收，期间徒然占用容量）。
        if written_crop_keys:
            bucket = bucket_for(parse_key(written_crop_keys[0]), tenant_id=state.tenant_id)
            await storage.delete_many(written_crop_keys, bucket=bucket)
        raise

    # 只有在 persist_question 真正成功之后才计入 completed——失败路径必须让这道题的
    # 题号从"已完成"集合里消失，否则重试时的题号计数会错误地认为它已经处理过。
    state.completed[completed_key] = question


#: `_apply_corrections` 只接受这几个顶层字段——与 `VERIFY_SYSTEM_PROMPT` 里声明的
#: 六个可修正字段逐字对齐（assets 不在其中：位置/像素坐标恒以路径 A 为准，见
#: `prompts.py` 关于 corrections 的说明）。
_QUESTION_TYPE_VALUES: Final[frozenset[str]] = frozenset(t.value for t in QuestionType)


def _apply_corrections(question: ParsedQuestion, corrections: Mapping[str, Any]) -> ParsedQuestion:
    """把 ``verify`` 事件里 ``action=correct`` 的 ``corrections`` 局部字段合并进路径 A

    的题目，产出"视觉认为正确"的版本，供 ``derive_agreement()``/落库使用。字段级校验
    刻意写得比 ``normalize.py`` 的整题归一化更宽松——这里处理的是模型已经认可过路径 A
    绝大部分转录、只纠正少数具体字段的场景，不是从零校验一份完全不可信的原始 JSON；
    没有通过类型检查的字段原样保留 ``question`` 的旧值，不强行落一个错误的默认值。
    """
    updates: dict[str, Any] = {}
    if isinstance(corrections.get("stem"), str):
        updates["stem"] = corrections["stem"]
    if isinstance(corrections.get("answer"), str):
        updates["answer"] = corrections["answer"]
    if isinstance(corrections.get("analysis"), str):
        updates["analysis"] = corrections["analysis"]
    if "score" in corrections:
        score = corrections["score"]
        is_number = isinstance(score, (int, float)) and not isinstance(score, bool)
        updates["score"] = float(score) if is_number else None
    question_type = corrections.get("type")
    if question_type in _QUESTION_TYPE_VALUES:
        updates["type"] = QuestionType(question_type)
    raw_options = corrections.get("options")
    if isinstance(raw_options, list):
        updates["options"] = tuple(
            ParsedOption(key=str(o.get("key", "")), content=str(o.get("content", "")))
            for o in raw_options
            if isinstance(o, dict)
        )
    return replace(question, **updates) if updates else question


async def _handle_verify(
    record: VerifyRecord,
    *,
    state: ExtractionState,
    repo: ExtractionRepositoryPort,
    storage: StoragePort,
    cropper: ImageCropPort,
) -> None:
    """08b 第二阶段：视觉对清单里一条 ``manifest_id`` 的核实结果。

    未知 id、重复回应两类协议违约**不在这里立刻抛错**——`state.verify_responses`
    原样记下这次回应，交给 `done` 之后的 `build_verification_report()` 一次性、
    集中校验（那个函数已经有完整的单测覆盖这两类违约）。这里只需要保证：真正遇到
    未知 id 或重复回应时不重复落库（未知 id 找不到清单条目，天然没有内容可落；重复
    回应用 ``already_seen`` 提前短路，避免同一道题被 ``persist_question`` 调用两次）。
    """
    if state.received_done:
        raise ExtractionProtocolError("verify 事件出现在 done 事件之后")
    if state.manifest is None:
        # 结构上不应该发生：只有 assemble_extraction_request 构造过清单、切到 verify
        # 协议提示词时，模型才可能被要求输出 verify 事件。留作防御性断言。
        raise ExtractionProtocolError("verify 事件出现，但本次识别没有可用的核实清单")

    manifest_id = record.manifest_id
    already_seen = any(seen_id == manifest_id for seen_id, _ in state.verify_responses)
    state.verify_responses.append((manifest_id, record.action))
    if already_seen:
        return

    item = find_manifest_item(state.manifest, manifest_id)
    if item is None:
        return

    text_question = item.question
    matched_key = (text_question.section_label, text_question.number)

    corrected_question: ParsedQuestion | None = None
    if record.action is VerifyAction.CORRECT:
        corrected_question = _apply_corrections(text_question, record.corrections or {})

    comparison = derive_agreement(
        record.action,
        text_question,
        corrected_question,
        content_kind=state.content_kind or ContentKind.WITH_ANSWERS,
    )
    final_question = corrected_question if corrected_question is not None else text_question

    section_id = state.section_ids.get(final_question.section_label)
    if section_id is None:
        # 防御性兜底，理由同 `_ingest_text_only_questions` 同名分支：正常情况下
        # `assemble_extraction_request` 已经用 `text_result.sections` 预先
        # `ensure_sections()` 过全部节，这里不应该落空。
        new_section = next(
            (s for s in state.sections if s.label == final_question.section_label),
            ParsedSection(
                ordinal=max((s.ordinal for s in state.sections), default=0) + 1,
                label=final_question.section_label,
            ),
        )
        new_ids = await repo.ensure_sections([new_section])
        state.section_ids = {**state.section_ids, **new_ids}
        if not any(s.label == new_section.label for s in state.sections):
            state.sections = (*state.sections, new_section)
        section_id = state.section_ids[final_question.section_label]

    if (section_id, final_question.number) in state.approved_keys:
        # 与 `_handle_question` 同一条规则：教师已经审核通过的内容优先于任何核实结果，
        # 连写事务都不该开。
        state.matched_text_keys.add(matched_key)
        state.completed[matched_key] = final_question
        return

    # `vision_variant_payload` 只在 CORRECT 时非空——CONFIRM/NOT_VISIBLE 下视觉没有
    # 产出任何独立于路径 A 的转录内容，没有另一份"视觉版本"可供审核页并排展示。
    vision_payload = serialize_parsed_question(corrected_question) if corrected_question is not None else None
    field_diff = [
        {
            "field": diff.field,
            "textValue": diff.text_value,
            "visionValue": diff.vision_value,
            "similarity": diff.similarity,
            "suspicious": diff.suspicious,
        }
        for diff in comparison.field_diffs
    ] or None

    written_crop_keys: list[str] = []
    try:
        assets = await _crop_question_assets(
            final_question, state=state, storage=storage, cropper=cropper, written_crop_keys=written_crop_keys
        )
        decision = _review_decision(state, comparison.agreement, final_question)
        draft = QuestionDraft(
            section_id=section_id,
            number=final_question.number,
            type=final_question.type,
            stem=final_question.stem,
            options=tuple(_option_payload(option) for option in final_question.options),
            answer=final_question.answer,
            analysis=final_question.analysis,
            answer_status=decision.answer_status,
            page_number=final_question.page_number,
            bbox={},
            status=decision.status,
            needs_human_review=decision.needs_human_review,
            confidence=final_question.confidence,
            score=Decimal(str(final_question.score)) if final_question.score is not None else Decimal("0"),
            tags=final_question.tags,
            assets=tuple(assets),
            vision_variant_payload=vision_payload,
            text_variant_payload=serialize_parsed_question(text_question),
            agreement=comparison.agreement,
            field_diff=field_diff,
            answer_source=comparison.answer_source,
            regions=_auto_regions(final_question, state.pages),
        )
        new_marker = {"section": final_question.section_label, "number": final_question.number}
        completed_markers = [*state.completed_markers, new_marker]
        await repo.persist_question(draft, completed=completed_markers)
    except Exception:
        if written_crop_keys:
            bucket = bucket_for(parse_key(written_crop_keys[0]), tenant_id=state.tenant_id)
            await storage.delete_many(written_crop_keys, bucket=bucket)
        raise

    state.matched_text_keys.add(matched_key)
    state.completed[matched_key] = final_question


async def _handle_extra(
    record: ExtraRecord,
    *,
    state: ExtractionState,
    repo: ExtractionRepositoryPort,
    storage: StoragePort,
    cropper: ImageCropPort,
) -> None:
    """08b 第二阶段：视觉上报清单之外、路径 A 完全没有捕捉到的题目。

    与 `_handle_question` 里"文本侧找不到匹配"的分支同构——两者都归结为
    ``compare_question(None, vision_question, ...)``，天然产出 ``VISION_ONLY``，
    这里直接复用同一个函数而不是重新写一遍判定逻辑（见 crossvalidate.py 模块
    docstring「08b 第二阶段」一节最后一条）。
    """
    if state.received_done:
        raise ExtractionProtocolError("extra 事件出现在 done 事件之后")

    sections_list = list(state.sections)
    question, _diagnostics = normalize_question(
        record.question,
        sections=sections_list,
        page_count=len(state.pages),
        allowed_tags=state.allowed_tags,
    )
    if len(sections_list) > len(state.sections):
        new_ids = await repo.ensure_sections(sections_list[len(state.sections) :])
        state.section_ids = {**state.section_ids, **new_ids}
    state.sections = tuple(sections_list)

    completed_key = (question.section_label, question.number)
    if completed_key in state.completed:
        raise ExtractionProtocolError(
            f"extra 题目与已核实的题目撞了同一个（节，题号）：节「{question.section_label}」"
            f"题号 {question.number}",
            section=question.section_label,
            number=question.number,
        )

    section_id = state.section_ids.get(question.section_label)
    if section_id is None:
        # 结构上不应该发生：上面已经对新增节调用过 `ensure_sections`，`normalize_question`
        # 保证 `question.section_label` 一定在 `sections_list` 里。留作防御性断言。
        raise ExtractionProtocolError(f"无法解析节「{question.section_label}」对应的 section_id")

    if (section_id, question.number) in state.approved_keys:
        state.completed[completed_key] = question
        state.extra_count += 1
        return

    written_crop_keys: list[str] = []
    try:
        assets = await _crop_question_assets(
            question, state=state, storage=storage, cropper=cropper, written_crop_keys=written_crop_keys
        )
        comparison = compare_question(
            None, question, content_kind=state.content_kind or ContentKind.WITH_ANSWERS
        )
        decision = _review_decision(state, comparison.agreement, question)
        draft = QuestionDraft(
            section_id=section_id,
            number=question.number,
            type=question.type,
            stem=question.stem,
            options=tuple(_option_payload(option) for option in question.options),
            answer=question.answer,
            analysis=question.analysis,
            answer_status=decision.answer_status,
            page_number=question.page_number,
            bbox={},
            status=decision.status,
            needs_human_review=decision.needs_human_review,
            confidence=question.confidence,
            score=Decimal(str(question.score)) if question.score is not None else Decimal("0"),
            tags=question.tags,
            assets=tuple(assets),
            vision_variant_payload=serialize_parsed_question(question),
            text_variant_payload=None,
            agreement=comparison.agreement,
            field_diff=None,
            answer_source=comparison.answer_source,
            regions=_auto_regions(question, state.pages, RegionSource.AUTO_VISION),
        )
        new_marker = {"section": question.section_label, "number": question.number}
        completed_markers = [*state.completed_markers, new_marker]
        await repo.persist_question(draft, completed=completed_markers)
    except Exception:
        if written_crop_keys:
            bucket = bucket_for(parse_key(written_crop_keys[0]), tenant_id=state.tenant_id)
            await storage.delete_many(written_crop_keys, bucket=bucket)
        raise

    state.completed[completed_key] = question
    state.extra_count += 1


async def _crop_question_assets(
    question: ParsedQuestion,
    *,
    state: ExtractionState,
    storage: StoragePort,
    cropper: ImageCropPort,
    written_crop_keys: list[str],
) -> list[AssetDraft]:
    """逐个 `ParsedImage` 裁剪、上传，返回草稿列表。

    ``written_crop_keys`` 由调用方在 try 块之前声明、传引用进来，每写出一个裁剪对象就
    立刻 `append`（不是攒够了在函数末尾一次性返回）——这样即使这一题的第 3 张图裁剪/
    上传失败，调用方也能看到第 1、2 张已经成功写出的 key 并回滚，不会因为异常从函数中间
    抛出、根本没走到 `return` 语句而把这两个 key 弄丢（`crop_key(...)` 只依赖调用方传入
    的 `document_id`/一个题目作用域 id/`asset_id`，不依赖任何数据库生成的主键，所以这个
    撤销列表在还没写库之前就能完整构造出来）。
    """
    assets: list[AssetDraft] = []
    # `crop_key()` 需要一个 question_id 位的 UUID 来给裁剪对象分配存储路径，但
    # `QuestionDraft`（这个 Port 的 DTO 形状）里没有 question_id 字段——真正的
    # questions.id 要等 `persist_question()` 落库之后才由仓储实现分配。这里生成一个
    # 独立的、仅用于裁剪对象存储路径命名空间的 UUID：它不需要、也不会被回填成
    # 数据库那一行的真实主键——`question_assets.crop_key` 只是一个不透明的字符串列，
    # 没有任何 FK 约束要求它的路径分段等于所属题目的真实 id。
    question_scope_id = uuid4()

    for position, image in enumerate(question.images):
        page_bytes = state.page_bytes.get(image.page_number)
        if page_bytes is None:
            # 不应该发生：assemble_extraction_request 已经把 ExtractionContext.pages 里
            # 每一页的字节都下载进了 state.page_bytes；normalize_question 校验过
            # image.page_number 落在 1..page_count 区间内。留作防御性断言。
            raise ExtractionProtocolError(f"缺少第 {image.page_number} 页的原始图片字节，无法裁剪题图")

        box = PercentBox(x=image.x, y=image.y, width=image.width, height=image.height)
        crop_result = await cropper.crop(page_bytes, box)

        asset_id = uuid4()
        key = crop_key(state.document_id, question_scope_id, asset_id)
        bucket = bucket_for(parse_key(key), tenant_id=state.tenant_id)
        await storage.put_bytes(key, crop_result.data, bucket=bucket, content_type=crop_result.content_type)
        written_crop_keys.append(key)

        page = _page_by_number(state, image.page_number)
        role = image.role_hint or AssetRole.QUESTION
        assets.append(
            AssetDraft(
                asset_id=asset_id,
                page_id=page.id if page is not None else None,
                kind=image.kind or AssetKind.FIGURE,
                role=role,
                option_key=image.option_key,
                # `normalize.py` 刻意不给 label 补默认值（"如实反映模型有没有给出这个
                # 字段"），但 `question_assets.label` 是 NOT NULL——落库草稿这一层必须
                # 补上默认值，沿用旧系统"题图"/"答案图"两档默认文案。
                label=image.label or _default_asset_label(role),
                source_key=None,
                crop_key=key,
                source=AssetSource.RENDERED_CROP,
                native_width=crop_result.width,
                native_height=crop_result.height,
                bbox={"x": image.x, "y": image.y, "width": image.width, "height": image.height},
                position=position,
            )
        )

    return assets


def _page_by_number(state: ExtractionState, page_number: int) -> SourcePage | None:
    for page in state.pages:
        if page.page_number == page_number:
            return page
    return None


def _default_asset_label(role: AssetRole) -> str:
    return "答案图" if role is AssetRole.ANSWER else "题图"


def _auto_regions(
    question: ParsedQuestion | None,
    pages: Sequence[SourcePage],
    source: RegionSource = RegionSource.AUTO_TEXT,
) -> tuple[RegionDraft, ...]:
    """docs/rebuild/10d §1.2 + 10e §2.2（决策 35）：文字侧题目的 spans → 自动框，
    题面段（``part == question``）与答案区（``part == answer``）各自落成一种 part 的 region。

    三种一致性来源都从「这道题的文字侧版本」取位置：核实协议的最终题目（`_apply_corrections`
    用 ``replace`` 保留了清单条目的 spans）、旧协议配对到的文字题、``text_only`` 的文字题本身。
    视觉独有的题传 ``None``，没有自动框（视觉的 ``regionHints`` 只有题面段）。页码不在本文档里的段、
    同一 (页, part) 的重复段直接丢弃——``question_regions`` 在 (question_id, page_number, part) 上唯一。
    顺序：题面段按页码在前，答案区按页码在后（每个 part 内的 position 由仓储从 0 编号）。
    """
    if question is None:
        return ()
    page_ids = {page.page_number: page.id for page in pages}
    regions: dict[tuple[SpanPart, int], RegionDraft] = {}
    for span in question.spans:
        key = (span.part, span.page_number)
        page_id = page_ids.get(span.page_number)
        if key in regions or page_id is None:
            continue
        regions[key] = RegionDraft(
            page_id=page_id, page_number=span.page_number, bbox=dict(span.bbox), source=source, part=span.part
        )
    part_order = {SpanPart.QUESTION: 0, SpanPart.ANSWER: 1}
    return tuple(regions[key] for key in sorted(regions, key=lambda item: (part_order[item[0]], item[1])))


def _option_payload(option: ParsedOption) -> dict[str, Any]:
    """`{key, content}` 键序固定——`docs/rebuild/11`（变式内容哈希 R3）要求

    `Question.options`（`ORDERED_JSON` 列）逐字节保留这个顺序，`imageRef` 只在
    `option.image_ref` 非空时追加在后面，不影响没有图片选项的题目的哈希输入。
    """
    payload: dict[str, Any] = {"key": option.key, "content": option.content}
    if option.image_ref is not None:
        payload["imageRef"] = option.image_ref
    return payload


def _normalize_document_meta(raw: Mapping[str, Any]) -> ParsedDocumentMeta:
    """meta 事件 `documentMeta` 原始 dict（camelCase，见 `prompts.py` 的事件示例）→

    `ParsedDocumentMeta`。``content_kind`` 恒为 `None`——v5 事件协议的 ``documentMeta``
    没有 ``contentKind`` 键（视觉模型不自报文档类型），这个字段本来就不是"模型觉得
    这是什么类型的文档"的意思。真正落库的 `documents.content_kind` 由
    `doc_kind.detect_content_kind()` 基于路径 A 的文字层单独算出（见
    `assemble_extraction_request`），走 `ExtractionState.content_kind`/
    `write_stream_meta(content_kind=...)`，不经过 `ParsedDocumentMeta` 这个字段。
    """

    def _text(field_name: str) -> str | None:
        value = raw.get(field_name)
        return value if isinstance(value, str) and value else None

    year_raw = raw.get("year")
    year = year_raw if isinstance(year_raw, int) and not isinstance(year_raw, bool) else None
    return ParsedDocumentMeta(
        subject=_text("subject"),
        grade=_text("grade"),
        year=year,
        exam_type=_text("examType"),
        region=_text("region"),
        school=_text("school"),
        content_kind=None,
    )


# ── reconcile_document ───────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class ExtractionFailure:
    """描述一次识题失败——供 `reconcile_document` 决定重试还是判定终态失败。

    ``attempt`` 是 `document_jobs.attempt`（job_attempt）——真正的有效尝试次数由
    `reconcile_document` 结合 `state.attempt`（run_attempt，若有）用
    `ingestion.retry.effective_attempt()` 一起算出来，调用方不需要自己算。
    """

    code: str
    message: str
    retryable: bool
    attempt: int
    retry_after_seconds: float | None = None
    rnd: float = 0.0


@dataclass(frozen=True, slots=True)
class ReconcileResult:
    decision: TerminalDecision
    diagnostics: Mapping[str, Any]


async def reconcile_document(
    *,
    repo: ExtractionRepositoryPort,
    storage: StoragePort,
    state: ExtractionState | None = None,
    failure: ExtractionFailure | None = None,
) -> ReconcileResult:
    """识题任务跑到终态时**唯一**的写入点——成功、失败、重试等待三条路径都从这里出。

    三种调用形状：

    - ``failure`` 非空：这次尝试失败了，按 `ingestion.retry` 的退避/熔断规则决定是
      `retry_wait` 还是 `failed`。
    - ``failure`` 为空、``state`` 非空：流式解析正常跑完，做题号完整性校验 + 落终态。
    - 两者都为空：**replay**——``find_completed_run()``/``load_stored_diagnostics()``
      证明了这份文档此前已经有一次识别真的跑完过。**这次调用仍然会写**（`repo.
      finalize()`，fix round 1 finding 1）——旧实现这里曾经是纯只读的,导致"worker
      在 `finish_run()` 提交之后、`finalize()` 提交之前被杀掉"这种崩溃永远无法自愈
      （document_jobs 卡在 processing,租约反复过期/回收,`attempt` 涨到上限后被误判成
      failed,即使题目早就全部正确落库）。对一份早就 finalize 过的文档重复调用这里是
      天然幂等的安全操作,不会报错也不会把状态改坏——见 `_reconcile_replay` 的说明。
    """
    if failure is not None:
        return await _reconcile_failure(failure, state=state, repo=repo)
    if state is not None:
        return await _reconcile_success(state, repo=repo, storage=storage)
    return await _reconcile_replay(repo=repo)


def _success_decision() -> TerminalDecision:
    """成功终态的规范决定——``_reconcile_success``（真的跑完一次流式解析）与

    ``_reconcile_replay``（发现一次已经完成的 run，直接复用同一个决定，fix round 1
    finding 1）共用同一份字段，不允许两处各自维护一份、后续改一处忘了改另一处。
    """
    return TerminalDecision(
        document_status=DocumentStatus.REVIEWING,
        job_status=DocumentJobStatus.COMPLETE,
        run_status=ExtractionRunStatus.COMPLETE,
        stream_phase="complete",
        stream_message="整卷识别完成，进入人工审核",
        terminal_error=None,
        error_code=None,
        next_attempt_at=None,
        reset_failure_streak=True,
    )


async def _reconcile_failure(
    failure: ExtractionFailure, *, state: ExtractionState | None, repo: ExtractionRepositoryPort
) -> ReconcileResult:
    # `state is None` 意味着这次失败发生在 run 被激活之前（例如凭据解密失败）——
    # `ingestion.retry.effective_attempt` 自己的 docstring 说得很明确：这种情况下
    # run_attempt 停在 0，只有 job_attempt（`failure.attempt`）在走。这里曾经错误地拿
    # `failure.attempt` 本身当 run_attempt 传进去，等价于对同一次尝试计了两遍
    # （`effective_attempt` 内部还会 `+1`），会让"尚未激活过 run 的失败"比真实情况多算
    # 一次尝试，提前一次触发 `should_pause` 熔断。
    run_attempt = state.attempt if state is not None else 0
    eff = effective_attempt(run_attempt, failure.attempt)
    retry_after = int(failure.retry_after_seconds) if failure.retry_after_seconds is not None else None
    delay = retry_delay_seconds(eff, retry_after_seconds=retry_after, rnd=failure.rnd)

    # 本阶段裁决 3：有内容就不 blanket-fail 整份文档。`documents_failed_unapproves`
    # 触发器（04 阶段）在 `documents.status` 转为 `failed` 时会把这份文档所有已经
    # approved 的题目级联打回 `needs_attention`——重跑失败不该悄悄撤销教师之前的审核
    # 工作。这是相对旧系统（旧实现无条件把 `documents.status` 设成 `failed`）的一个
    # 刻意偏离，不是疏漏。
    #
    # 终审复核 Important 3：这里原来只看 `state.completed`——**本次尝试**解析出了几道
    # 题。但裁决 3 要保护的是**上一次跑成功、教师已经审过**的题目，而一次在拿到第一道
    # 题之前就失败的重跑（凭据错误、超时、meta 事件协议违约）`state.completed` 恒为空，
    # 于是照样写 FAILED、照样触发触发器、照样把上一轮所有 approved 题目打回去——正好是
    # 这条裁决存在的理由所指的那个场景。所以必须再问一次数据库。
    #
    # 两个条件的分工：`state.completed` 覆盖"本次尝试已经写进库、但还没来得及被审核"的
    # 题目（它们此刻还不是 approved，`has_approved_questions()` 看不到）；
    # `repo.has_approved_questions()` 覆盖"上一轮留下的、已经 approved"的题目。缺任何
    # 一半都有真实漏网场景。后者的条件与触发器的 `AND status = 'approved'` 逐字对齐
    # （见该 Port 方法的 docstring 说明为什么不用"有没有任何题目"这个更宽的近似）。
    has_partial_content = state is not None and bool(state.completed)

    if should_pause(eff) or not failure.retryable:
        # 只在真的要写 FAILED 的这一支上查——retry_wait 那一支根本不碰
        # `documents.status`，触发器不会被触发，多这一次查询没有任何意义；
        # 而 `has_partial_content` 已经为真时答案也已经确定，同样不必查。
        protect_approved = has_partial_content or await repo.has_approved_questions()
        decision = TerminalDecision(
            document_status=DocumentStatus.REVIEWING if protect_approved else DocumentStatus.FAILED,
            job_status=DocumentJobStatus.FAILED,
            run_status=ExtractionRunStatus.FAILED,
            stream_phase="error",
            stream_message=failure.message,
            terminal_error=failure.message,
            error_code=failure.code,
            next_attempt_at=None,
            reset_failure_streak=False,
        )
    else:
        decision = TerminalDecision(
            document_status=DocumentStatus.EXTRACTING,
            job_status=DocumentJobStatus.RETRY_WAIT,
            run_status=ExtractionRunStatus.RETRY_WAIT,
            stream_phase="retry_wait",
            stream_message=failure.message,
            terminal_error=failure.message,
            error_code=failure.code,
            next_attempt_at=now() + timedelta(seconds=delay),
            reset_failure_streak=False,
        )

    await repo.finalize(decision)
    diagnostics = {
        "errorCode": failure.code,
        "attempt": eff,
        "retryable": failure.retryable,
        "delaySeconds": delay if decision.next_attempt_at is not None else None,
    }
    return ReconcileResult(decision=decision, diagnostics=diagnostics)


async def _reconcile_success(
    state: ExtractionState, *, repo: ExtractionRepositoryPort, storage: StoragePort
) -> ReconcileResult:
    if not state.received_done:
        raise ExtractionProtocolError("识别流尚未完整结束（缺少 done 事件），无法对账终态")

    # 08b 第二阶段：两套协议的终态对账走不同的完整性校验——旧协议靠"自报总数与实际
    # 输出数量精确相等"（`build_numbering_report`），verify 协议靠"清单里的 id 是否
    # 都被合法地回应过"（`build_verification_report`，不要求每一条都真的被回应，
    # 未回应的条目由 `_ingest_text_only_questions` 兜底落库，不是这里的失败条件）。
    diagnostics: Mapping[str, Any]
    if state.protocol == "verify":
        if state.manifest is None:
            # 结构上不应该发生：`assemble_extraction_request` 只在构造过清单时才会把
            # `protocol` 设成 `"verify"`。留作防御性断言。
            raise ExtractionProtocolError("verify 协议缺少核实清单，无法对账终态")
        report = build_verification_report(
            state.manifest, state.verify_responses, extra_count=state.extra_count
        )
        diagnostics = report.as_diagnostics()
        pipeline_version = PIPELINE_VERSION_VERIFY
    else:
        if state.question_total is None:
            raise ExtractionProtocolError("识别流尚未完整结束（缺少 meta 事件），无法对账终态")
        # 让它在题号一个都没有、或与 meta 自报的 questionCount 对不上时抛
        # `ExtractionProtocolError`——这就是"这次识别本身不可信"的正确失败模式，调用方
        # 应该在自己的 try/except 里捕获后，再发起一次带 `failure=...` 的
        # `reconcile_document` 调用，不在这个函数内部吞掉。
        numbering = build_numbering_report(
            list(state.completed.values()), list(state.sections), declared_total=state.question_total
        )
        diagnostics = numbering.as_diagnostics()
        pipeline_version = PIPELINE_VERSION

    # 08b：keep 必须合并 completed（视觉识别/verify 核实）与 text_only_completed
    # （纯文字题/未回应的清单条目）——两者都已经落库，`finish_run()` 只删除"不在
    # keep 里、且未 approved"的题目，漏了任何一半都会让它们在同一次 finish_run()
    # 里被自己刚写出的清理逻辑立刻删掉。
    keep = [
        (state.section_ids[section_label], number)
        for (section_label, number) in (*state.completed, *state.text_only_completed)
    ]
    raw_json: dict[str, Any] = {
        "pipelineVersion": pipeline_version,
        "meta": asdict(state.document_meta),
        "diagnostics": diagnostics,
    }
    dropped_crop_keys = await repo.finish_run(raw_json=raw_json, keep=keep, meta=state.document_meta)
    if dropped_crop_keys:
        # `StoragePort.delete_many` 按自己的 Port 契约返回删除失败的 key 列表而不是抛
        # 异常（见 `jianti_domains.ports.StoragePort.delete_many` 的 docstring），但真实
        # `MinioStorage.delete_many` 在系统性故障（连接中断之类的 `S3Error`）时会
        # wrap-and-raise，不只是把失败的 key 塞进返回值——docstring 描述的是"每个 key
        # 各自成败"的正常情形，没有覆盖"整个请求都发不出去"的情形。这里必须用
        # try/except 兜住：这一步已经在 `repo.finish_run()`（题号完整性已校验通过、
        # 所有题目已落库）之后，一次纯粹的存储层抖动绝不能让下面的 `repo.finalize()`
        # 跑不到——那会把一份已经彻底成功的识别，卡在 EXTRACTING 状态出不来。清理失败
        # 遗留的孤儿裁剪对象由 `UPLOAD_GRACE_HOURS`（`storage_keys.py`，24 小时）之后的
        # `gc-objects` 兜底回收，不需要这次调用同步保证清理成功。
        try:
            bucket = bucket_for(parse_key(dropped_crop_keys[0]), tenant_id=state.tenant_id)
            await storage.delete_many(dropped_crop_keys, bucket=bucket)
        except Exception:
            logger.exception("清理已完成识别丢弃的孤儿裁剪对象失败，已忽略，等待 GC 兜底回收")

    decision = _success_decision()
    await repo.finalize(decision)
    return ReconcileResult(decision=decision, diagnostics=diagnostics)


async def _reconcile_replay(*, repo: ExtractionRepositoryPort) -> ReconcileResult:
    """replay：``state``/``failure`` 都没传，意味着调用方看到的是一次已经跑完的识别。

    两种真实调用方各自路过这里：

    1. **worker 自己的"崩溃-between-commits 自愈"路径**（fix round 1 finding 1）：
       `_reconcile_success` 把 `repo.finish_run()`（把结果写进 extraction_runs、题目
       落库）与 `repo.finalize()`（把 document_jobs/documents 推进终态）拆成两个独立
       事务——如果 worker 进程恰好在两次提交之间被杀掉，`extraction_runs` 已经是
       complete（`raw_json` 已写），但 `document_jobs` 还停在 processing，租约自然
       过期后被回收、提升回 queued，下一个真正接手的 worker 跑
       `assemble_extraction_request` 时会命中 `find_completed_run()`，返回
       `IdempotentReplay`，最终以 `state=None`/`failure=None` 调用到这里。这份文档的
       document_jobs **从未被真正 finalize 过**——旧实现这个分支只读一遍诊断信息就
       返回，document_jobs 永远卡在 processing，租约再次自然过期、再次被回收，
       `attempt` 一路涨到 `MAX_ATTEMPTS`，最终被误判成 failed，即使整卷识别本身早就
       彻底成功、每一道题都已经正确落库。**修复：这个分支能走到本身就证明了
       `find_completed_run()`/`load_stored_diagnostics()` 已经读到一次成功完成的
       run，这里必须像 `_reconcile_success` 一样真正调用一次 `repo.finalize()`**，
       让这份文档自愈到 complete/reviewing，不再需要"重新跑一次流式解析"才能终结。
    2. **只读的 HTTP 重新拉取**（这份文档早就被 finalize 过，调用方只是想重新读一次
       终态结果）：这次 `repo.finalize()` 调用因此是对同一批终值的重复写入——
       `SqlExtractionRepository.finalize()` 是一条按 `document_id`/`page_number=1`
       做的无条件 UPDATE（不检查"当前状态必须是 X 才允许"），且这类只读调用方不持有
       租约（构造 `repo` 时 `lease_owner=None`）会让 `assert_lease` 整体跳过——对同一批
       终值重复执行是天然幂等的安全操作，不会报错，也不会把状态改坏（见
       `tests/integration/test_extraction_repository.py::
       test_reconcile_document_replay_finalizes_a_job_stuck_between_finish_run_and_finalize`
       用真实 PostgreSQL 验证的第二次调用）。

    两种场景没法、也不需要从 `repo`/`diagnostics` 本身区分开：`decision` 的取值完全
    一样（复用 `_reconcile_success` 同一个 `_success_decision()`），区别只在于调用方
    构造 `repo` 时有没有绑定 `lease_owner`（有没有真的持有这把租约）。

    ``document_status`` 恒为 `REVIEWING`，不像 `_reconcile_failure` 那样再区分"有没有
    题目"——`ExtractionRepositoryPort` 目前没有一个能在 replay 场景下廉价读出"这次
    识别到底出了几道题"的方法（`diagnostics` 只是 `load_stored_diagnostics()` 读到的、
    结构未经 Port 约束的 `raw_json`），而这个分支能走到本身就已经证明
    `finish_run()` 曾经成功提交过——一次成功提交的 run 几乎不可能是"零题"
    （`_reconcile_success` 在调用 `finish_run()` 之前已经用 `build_numbering_report`
    校验过题号完整性），`REVIEWING` 是这里唯一合理、不需要额外查询的默认值。
    """
    diagnostics = await repo.load_stored_diagnostics()
    if diagnostics is None:
        # 这份文档从未真正跑完过一次识别——调用方在错误的时机发起了只读 replay。
        # `jianti_core.errors` 里没有一个专门对应"资源存在但还没到能被只读回放的状态"
        # 的类型；`ConflictError`（409，"操作与当前状态冲突"）是现有类型里语义最贴近的
        # 结构性父类——资源（这次识题任务）存在，只是当前状态（尚未完成）不允许这个
        # 只读操作。
        raise ConflictError("识题任务尚未有已保存的终态诊断，无法执行只读对账")

    decision = _success_decision()
    await repo.finalize(decision)
    return ReconcileResult(decision=decision, diagnostics=diagnostics)
