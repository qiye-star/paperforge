"""ingestion 领域私有的仓储 / 裁剪端口（Protocol）与 DTO。

## 为什么这两个 Port 放在 `jianti_domains.ingestion` 里而不是顶层 `jianti_domains.ports`

顶层 `jianti_domains.ports` 放的是 `StoragePort`/`ModelPort`/`TaskQueuePort`——这三个被
多个领域共用（`bank` 也读写对象存储、`billing` 也调模型网关）。`ExtractionRepositoryPort`/
`ImageCropPort` 只有 ingestion 自己的 08 识题管道 worker 用得到，先例是
`jianti_domains.billing.ports` 里的 `QuotaPort`/`UsageSinkPort`——同样是"只有本领域用，
放子包内部而不是顶层"的做法。这不违反 `setup.cfg` 的 `domain-isolation` 契约：那条契约
只约束六个 `jianti_domains.<domain>` 子包互相之间不能 import，不约束某个子包拥有自己的
私有子模块——本文件不会被 `identity`/`bank`/`papers`/`teaching`/`billing` 中任何一个
import，契约不受影响。

## 一个方法＝一个事务，且领域层永远拿不到 `Session`

`ExtractionRepositoryPort` 的每一个写方法，在真实实现（后续任务）里都是独立的一个数据库
事务，且事务的第一条语句永远是租约断言。领域层不持有、也看不到 `Session` 对象，方法签名
里也没有任何一个 `lease_owner`/`worker_id` 字符串参数——具体的
`tenant_id`/`document_id`/`lease_owner` 由实现类在**构造时**（`__init__`）绑定好，不是
按每次调用传入。这是一个刻意的结构选择：它让"忘了断言租约"这件事在领域层写不出来——
没有一个 `Session` 可以让人绕过断言直接查询，只有实现类（adapter）才拿得到那个 `Session`，
断言与否是 adapter 的职责而不是每个调用点要记得做的事。`lease_owner` 若在构造时绑定成
`None`，代表这次调用没有 worker 持有租约——例如教师在审核页直接触发的 HTTP 写路径——
此时跳过租约断言，对应旧实现 `if (workerId) { assertLease(...) }` 的同一条分支。

## 没有 `ProgressPort`

SSE/进度事件由真实的仓储实现（`SqlExtractionRepository`，后续任务）在**每个事务
commit 之后**发布到 Redis，不是领域层再调用一个独立的 Port 方法去发。好处：一个从未真正
提交的进度事件在结构上根本不可能发出——租约丢失导致事务回滚时，代码路径压根没有走到
"commit 之后"那一步，自然什么都不会发；领域层也因此少一个 Port，不需要在每个写点旁边
再记一句"发进度事件"。
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal
from typing import Any, Literal, Protocol
from uuid import UUID

from jianti_domains.enums import (
    AnswerSource,
    AnswerStatus,
    AssetKind,
    AssetRole,
    AssetSource,
    ContentKind,
    DocumentJobStatus,
    DocumentStatus,
    ExtractionAgreement,
    ExtractionRunStatus,
    LooseImageReason,
    MaterialOrigin,
    QuestionStatus,
    QuestionType,
    RegionPart,
    RegionSource,
)
from jianti_domains.ingestion.integrity import DocumentIntegrity
from jianti_domains.ingestion.schema import ParsedDocumentMeta, ParsedSection, ParseResult

# `DocumentIntegrity`（ingestion.integrity）与 `ParsedSection`/`ParsedDocumentMeta`
# （ingestion.schema）都不 import 本模块——两边都只依赖 stdlib/jianti_domains.enums，
# 没有循环 import 的风险，因此这里精确标注它们的真实类型，不用 `Any` 占位。


# ── 只读 DTO：ExtractionContext 与它的成员 ──────────────────────────


@dataclass(frozen=True, slots=True)
class SourcePage:
    """已入库的一页原卷图，供 worker 拼多模态请求时使用。"""

    id: UUID
    page_number: int
    storage_key: str
    width: int
    height: int
    byte_size: int
    text_layer: Mapping[str, Any] | None = None
    #: 路径 A 在这一页做的图片选项几何归组假设（docs/rebuild/08b §4.4）——随 text_layer
    #: 一起在确认页面上传时写入，供 `build_user_text()` 的 `image_hypotheses` 参数使用。
    image_hypotheses: Mapping[str, Any] | None = None


@dataclass(frozen=True, slots=True)
class SectionRow:
    """一行已持久化的 `document_sections` 记录的最小投影。

    与写路径的 `ensure_sections()`（入参是刚解析出的 `ParsedSection`，返回新写入/复用的
    `label -> section_id` 映射）是两回事：`SectionRow` 是读路径 `load_context()` 给出的
    "这份文档此刻已经有哪些节"的快照。
    """

    id: UUID
    ordinal: int
    label: str


@dataclass(frozen=True, slots=True)
class ExtractionContext:
    """`load_context()` 的返回值——一次识题任务开始前需要的全部只读上下文。"""

    tenant_id: UUID
    document_id: UUID
    document_name: str
    page_count: int
    subject: str | None
    grade: str | None
    content_kind: ContentKind | None
    created_by: UUID | None
    profile_id: UUID | None
    pages: tuple[SourcePage, ...]
    sections: tuple[SectionRow, ...]
    #: 已经处于 approved 状态的题目复合键集合（`(section_id, number)`），供写路径判断
    #: 某道解析出来的题目是否应当被跳过——与 `PersistedQuestion.skipped_because_approved`
    #: 对应。
    approved_keys: frozenset[tuple[UUID, str]]
    allowed_tags: tuple[str, ...]
    #: 路径 A 对整份文档的完整解析结果（docs/rebuild/08b §3.3）——`None` 表示这份文档
    #: 没有可用的路径 A 结果（教师还没上传、或前端判定应当降级），管道据此恒使用
    #: `ExtractionAgreement.VISION_SINGLE`，与 08 阶段现状完全一致。
    text_parse_result: ParseResult | None


@dataclass(frozen=True, slots=True)
class ActiveRun:
    """`activate_run()` 的返回值：本次（或幂等复用的）extraction_runs 行的标识与尝试次数。"""

    run_id: UUID
    attempt: int


@dataclass(frozen=True, slots=True)
class CompletedRun:
    """`find_completed_run()` 命中时的返回值——幂等 replay：同一个 `idempotency_key` 此前

    已经跑完过，直接把当时的结果原样返回，不重新调用模型。
    """

    run_id: UUID
    provider: str
    model: str
    raw_json: Mapping[str, Any] | None


# ── 写路径 DTO ──────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class AssetDraft:
    """一个 asset（题图/选项图/表格图）的落库草稿，挂在某个 `QuestionDraft.assets` 下。"""

    asset_id: UUID
    page_id: UUID | None
    kind: AssetKind
    role: AssetRole
    option_key: str | None
    label: str
    source_key: str | None
    crop_key: str | None
    source: AssetSource
    native_width: int | None
    native_height: int | None
    bbox: Mapping[str, float]
    position: int


@dataclass(frozen=True, slots=True)
class RegionDraft:
    """一段自动框选（`question_regions` 行）的落库草稿——docs/rebuild/10d §1.2。

    只有 `auto_*` 来源会经过这里；`manual` 框只由 `PUT /questions/{id}/regions` 写入。
    10e（决策 35）：`part` 区分题面框与答案区，两种按 part 分别替换（见 `regions.plan_region_replacement`）。
    """

    page_id: UUID | None
    page_number: int
    bbox: Mapping[str, float]
    source: RegionSource
    part: RegionPart = RegionPart.QUESTION


@dataclass(frozen=True, slots=True)
class LooseImageCandidate:
    """待绑定图片的一个候选题（docs/rebuild/10e §2.1）：按 (节, 题号) 指认，落库时由仓储解析成题目 id，
    解析不到的丢弃。``relation`` 是这道题相对图片的位置（空档下方 = ``after``）。"""

    section_id: UUID
    number: str
    relation: Literal["before", "after"]
    suggested: bool


@dataclass(frozen=True, slots=True)
class LooseImageDraft:
    """一张待绑定图片（`document_images` 行）的落库草稿——docs/rebuild/10e §2.2。

    `(page_number, image_key)` 是跨多次识别的稳定键：已经做过决定（bound/ignored）的行按它保留。
    """

    page_id: UUID | None
    page_number: int
    image_key: str
    bbox: Mapping[str, float]
    native_width: int | None
    native_height: int | None
    reason: LooseImageReason
    candidates: tuple[LooseImageCandidate, ...]


@dataclass(frozen=True, slots=True)
class MaterialDraft:
    """一则共用材料的落库草稿（docs/rebuild/10d §三）。``member_numbers`` 在 ``section_id`` 这一节内解析。"""

    section_id: UUID
    ordinal: int
    content: str
    page_number: int
    regions: tuple[Mapping[str, Any], ...]
    member_numbers: tuple[str, ...]
    origin: MaterialOrigin


@dataclass(frozen=True, slots=True)
class QuestionDraft:
    """`persist_question()` 的入参——一道题从解析结果规整成落库形状后的完整草稿。

    ``vision_variant_payload``（曾用名 ``variant_payload``，08b 改名以便与新增的
    ``text_variant_payload`` 对称）非 ``None`` 时 upsert 一行 `source=vision` 的
    `question_extraction_variants`；``text_variant_payload`` 非 ``None`` 时同样 upsert
    一行 `source=text`——两条路径各自的完整解析结果并排存放，供审核页展示差异（08b
    文档 §6.4）。两个字段都是 ``Mapping[str, Any] | None`` 而不是其中一个恒为必填：
    08 阶段/08b 的 `vision_only`/`both_agree`/`conflict` 情形恒有 vision 一侧，但
    `text_only`（路径 A 找到、视觉的流里从未发出对应 question 事件）完全没有 vision
    内容可写，如果 vision 一侧是必填字段，这种情形就无法诚实地表达"这一行不存在"。
    ``field_diff``/``answer_source`` 是交叉校验的输出，与 ``agreement`` 一起写在
    实际存在的那些行上（这对值描述的是"这次比较"的结果，不专属于某一条路径）。
    三者在 08 阶段（单路视觉，没有交叉校验）恒为 ``None``。
    """

    section_id: UUID
    number: str
    type: QuestionType
    stem: str
    options: tuple[Mapping[str, Any], ...]
    answer: str
    analysis: str
    answer_status: AnswerStatus
    page_number: int
    bbox: Mapping[str, float]
    status: QuestionStatus
    needs_human_review: bool
    confidence: float
    score: Decimal
    tags: tuple[str, ...]
    assets: tuple[AssetDraft, ...]
    agreement: ExtractionAgreement
    vision_variant_payload: Mapping[str, Any] | None = None
    text_variant_payload: Mapping[str, Any] | None = None
    field_diff: Sequence[Mapping[str, Any]] | None = None
    answer_source: AnswerSource | None = None
    #: 10d：自动框（决策 29）。空元组 = 这次识题没有位置数据，**不动**该题已有的任何 region。
    #: 非空时：该题已有 `manual` region 则一行都不动，否则替换掉它的 `auto_*` region。
    regions: tuple[RegionDraft, ...] = ()


@dataclass(frozen=True, slots=True)
class PersistedQuestion:
    """`persist_question()` 的返回值。"""

    question_id: UUID
    #: 这道题命中了 `ExtractionContext.approved_keys`，因此没有覆盖已批准的内容——
    #: `question_id` 此时是既有行的 id，不是新插入的行。
    skipped_because_approved: bool


@dataclass(frozen=True, slots=True)
class ClaimOutcome:
    """`claim()` 的返回值——领取一次识题任务的结果。"""

    claimed: bool
    attempt: int
    reason: Literal["claimed", "no_capacity", "paused", "not_queued", "gone"]
    retry_at: datetime | None = None


@dataclass(frozen=True, slots=True)
class TerminalDecision:
    """`finalize()` 的入参——识题任务跑到终态（成功/失败/需要重试）时，document/job/run

    三张表要一起翻到的新状态，以及 SSE 终帧要带的 phase/message。
    """

    document_status: DocumentStatus
    job_status: DocumentJobStatus
    run_status: ExtractionRunStatus
    stream_phase: str
    stream_message: str
    terminal_error: str | None
    error_code: str | None
    next_attempt_at: datetime | None
    reset_failure_streak: bool


@dataclass(frozen=True, slots=True)
class PercentBox:
    """0-100 百分比、原点左上的裁剪框——与 `jianti_domains.ingestion.schema.ParsedImage`

    的坐标系约定一致（见该模块 docstring 的硬约束 1）。
    """

    x: float
    y: float
    width: float
    height: float


@dataclass(frozen=True, slots=True)
class CropResult:
    """`ImageCropPort.crop()` 的返回值：裁剪后的图片字节与其元信息。"""

    data: bytes
    content_type: str
    width: int
    height: int


# ── Protocol ────────────────────────────────────────────────────


class ExtractionRepositoryPort(Protocol):
    """一次识题任务（一个 document 在一次 worker 处理过程中）需要的全部读写操作。

    四个只读方法不经过租约断言；其余每个方法都是独立事务，且第一条语句是租约断言
    （`lease_owner=None` 时跳过）——见模块 docstring「一个方法＝一个事务」一节。
    """

    # ── 只读 ──

    async def load_context(self) -> ExtractionContext: ...

    async def find_completed_run(self, idempotency_key: str) -> CompletedRun | None: ...

    async def load_integrity(self) -> DocumentIntegrity: ...

    async def load_stored_diagnostics(self) -> Mapping[str, Any] | None: ...

    async def has_approved_questions(self) -> bool:
        """这份文档此刻有没有**已批准**（`status='approved'`）的题目。

        存在的唯一理由是本阶段裁决 3：04 阶段的 `documents_failed_unapproves` 触发器在
        `documents.status` 转成 `failed` 时会把这份文档所有 `status='approved'` 的题目
        级联打回 `needs_attention`，所以 `_reconcile_failure` 在准备写 `FAILED` 之前必须
        先问一句"这么写会不会撤销掉教师之前已经审过的工作"。

        条件与触发器自己的 `WHERE ... AND status = 'approved'` **逐字对齐**，不是
        "有没有题目"这个更宽的近似——用更宽的条件不会漏保护，但会让一份只有 pending 题目
        的文档也永远到不了 `failed`，那是另一个决定，不该顺手夹带在这条保护里；用更窄的
        条件（比如只看本次尝试解析出了几道题）则会漏保护，那正是这个方法要修的 bug。

        实现上应当是一条 `EXISTS`/`LIMIT 1` 查询，不要复用 `load_integrity()` 去数题目：
        后者是一次跨三张视图的联查，而这里只需要一个布尔值，且它落在失败路径上——一条
        本来就已经出错的任务不该再为诊断付一次重查询。
        """
        ...

    # ── 写：各自独立事务，第一条语句永远是租约断言（unless lease_owner is None）──

    async def claim(self) -> ClaimOutcome:
        """尝试领取本次识题任务，翻转 document_jobs/extraction_runs 的状态并递增 attempt。"""
        ...

    async def activate_run(
        self,
        *,
        idempotency_key: str,
        page_id: UUID | None,
        page_number: int,
        profile_id: UUID,
        provider: str,
        model: str,
    ) -> ActiveRun: ...

    async def ensure_sections(self, sections: Sequence[ParsedSection]) -> Mapping[str, UUID]:
        """按 `ParsedSection.label` 幂等地写入/复用 `document_sections` 行，

        返回 `label -> section_id` 映射供后续 `QuestionDraft.section_id` 使用。
        """
        ...

    async def write_stream_meta(
        self, *, question_total: int, meta: ParsedDocumentMeta, content_kind: ContentKind | None
    ) -> None: ...

    async def write_progress(self, *, phase: str, message: str) -> None: ...

    async def persist_question(
        self,
        draft: QuestionDraft,
        *,
        completed: Sequence[Mapping[str, str]],
    ) -> PersistedQuestion: ...

    async def replace_materials(self, materials: Sequence[MaterialDraft]) -> None:
        """docs/rebuild/10d §三：整份文档的**非人工**共用材料整体替换，并按 (section_id, number) 挂上成员题。

        教师建的材料（``origin = manual``）与挂在它下面的题一律不动——同 approved / manual region 的
        保护思路：重新识别不覆盖教师的决定。"""
        ...

    async def replace_loose_images(self, images: Sequence[LooseImageDraft]) -> None:
        """docs/rebuild/10e §2.2：整份文档的待绑定图片按这一次识别的结果替换。

        已经做过决定（``bound``/``ignored``）的图按 ``(page_number, image_key)`` **保留、不重置**；
        ``pending`` 的更新成本次结果，本次结果里没有、且仍是 ``pending`` 的删除。候选题按
        (section_id, number) 解析成题目 id，解析不到的候选丢弃（图本身照样落库）。"""
        ...

    async def finish_run(
        self,
        *,
        raw_json: Mapping[str, Any],
        keep: Sequence[tuple[UUID, str]],
        meta: ParsedDocumentMeta,
    ) -> Sequence[str]: ...

    async def finalize(self, decision: TerminalDecision) -> None: ...

    async def renew_lease(self) -> bool:
        """续租一次心跳。返回是否续租成功——`False` 意味着租约已经被判定丢失

        （过期后被另一个 worker 接管），调用方应当立刻停止本次处理。
        """
        ...

    async def release_lease(self) -> None: ...


class ImageCropPort(Protocol):
    """按 0-100 百分比 bbox 从页面图裁出一张题图/选项图/表格图。

    ``crop`` 声明成 ``async def`` 不是因为这件事本身是异步的——Pillow 的裁剪/重新编码是
    同步、CPU 密集的调用。真正的原因是：真实实现必须把 Pillow 调用包进
    ``asyncio.to_thread(...)``，否则识别一整卷几十张题图连续裁剪会独占事件循环，连带把
    同一个事件循环上定时续租的租约心跳协程一起堵死，导致租约在裁剪跑到一半时静默过期。
    把 ``await`` 点放进 Port 的签名里，真实实现就不可能"忘了"包一层
    ``asyncio.to_thread``——不这样做，签名在类型层面就不满足 ``ImageCropPort`` 协议。
    """

    async def crop(self, page_image: bytes, box: PercentBox) -> CropResult: ...
