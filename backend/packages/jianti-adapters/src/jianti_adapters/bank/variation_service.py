"""变式生成的应用服务（docs/rebuild/11 §2.1/§3/§4）：Task 9 的前置校验、幂等、僵尸扫描、检查点 ①②、
阶段可追溯；Task 10 的采用（检查点 ③、合成文档、两阶段清理）与放弃。

只收 ``session / ctx / model / storage``，不认识 FastAPI——R1 裁定同步请求，将来改成后台任务时
服务函数不用动。工作流本身（命题 → 规则层 → 审校）是纯逻辑，在
``jianti_domains.bank.variations.run_variation_workflow``；这里只做它前后的 IO：

1. **先扫僵尸**（同键、``generating``/``validating``/``reviewing`` 且 ``updated_at`` 早于 15 分钟前
   → ``failed``，``error_code = variation_run_interrupted``），再查该键：``awaiting_teacher`` → 原样返回
   缓存（``cached``，不重复计费）；其余状态 → 409 ``idempotency_conflict``（文案照旧四句）；
2. **R20**：组内非主版本换成主版本，运行的 ``source_question_id`` 与哈希都记主版本那一行；
3. **前置校验**（R25：在题库里 = ``approved`` 且文档 ``complete``）→ 读题图（R9：题面图 + 选项图 +
   材料图，合计 ≤ 4、单张 ≤ 8 MB、jpeg/png/webp）→ 选模型（R15）→ 允许标签；
4. **检查点 ①**：插入运行行并提交（记 ``source_snapshot_hash``）；并发同键由唯一约束
   ``(tenant_id, idempotency_key)`` 兜住，抢输的一方回退到第 1 步的重放判定（回查不到对方那一行 →
   原样抛出 ``IntegrityError``，不冒认）；
5. 工作流每进入一个阶段就把 ``status`` 与 ``result_json.stage_history`` 写库并提交（前端轮询按键
   读它，§4.2）——**只写还在跑的运行**（``_RunWriter``）：轮询的 GET 可能已经把它扫成 ``failed``，
   这时停下、抛 409 ``variation_run_state_conflict``，不把它复活；
6. **检查点 ②**：模型调用全部结束后按 ``run.source_question_id`` 重读原题、重算哈希；原题变了或离开
   题库 → 409 ``source_changed``，一道候选都不落（生成期间主版本被自动换掉不算变更，R20）；
7. 候选落 ``variation_candidates``（``awaiting_teacher``），运行 → ``awaiting_teacher``。

创建运行之后的任何失败都先把运行写成 ``failed``（``error`` 截 1000 字，``result_json.error_code``
记 code）再抛出（§4.3）；已经不在跑的运行（被扫成 ``failed``）保留扫描写下的原因。规则层拒绝
（``VariationRejectedError``）额外把完整的淘汰计数/原因（不是 422 响应体里截断到两条的那份）
merge 进 ``result_json``，与成功路径同一套键名，``GET /variation-runs/...`` 因此对失败的运行也
能报出真实的 ``workflow.rejectedCandidateCount``/``rejectedReasons``（final-fix Task 5）。

模型调用可能持续几分钟：调用方传进来的 ``model`` 应当是 ``jianti_api.deps.scoped_model``（配额 / 用量
各开短会话），本服务自己在每次模型调用之前都已提交、不留未结束的事务。

**采用**（``accept_variation_candidates``，§2.1⑥、§3.2③、§4.3、§4.4）：非锁预检（运行状态、所选候选、
原题哈希、规则层复验）→ 结束只读事务 → **事务之前**把题图 PNG 写进存储（key 在新合成文档下）→ 事务：
``FOR UPDATE`` 锁运行 → 检查点 ③（``FOR UPDATE`` 锁原题后重算哈希，并复查在题库里 / 非待复核 / 非变式）→
合成文档 + 节 + ``approved`` 题目（不进合并组，R21）+ 标签（``source = ai``，R13）+ 题图 → 候选与运行收尾 →
提交。没提交就回滚并删掉写过的 PNG（``gather(return_exceptions=True)``）。原题在生成之后被换下主版本不算
变化（R20）：检查的始终是运行记下的那一行。

**放弃**（``discard_variation_run``）：已 ``cancelled`` 原样返回（幂等）；只有 ``awaiting_teacher`` 能放弃。
采用 / 放弃都不经过 ``_RunWriter``：它们只处理 ``awaiting_teacher`` 的运行（生成阶段的写入早已结束），
互斥靠锁住运行行（``FOR UPDATE``）之后的状态复查。
"""

from __future__ import annotations

import asyncio
import base64
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, Final, cast
from uuid import UUID, uuid4

from sqlalchemy import ColumnElement, CursorResult, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.admin.tag_catalog import load_catalog_vocabulary
from jianti_adapters.bank.diagram_raster import render_diagram_png
from jianti_adapters.bank.question_groups import main_question_id_for
from jianti_adapters.bank.search_repository import load_teacher_profile
from jianti_adapters.bank.snapshots import VariationSourceRow, load_variation_source
from jianti_adapters.bank.tags import get_or_create_tags
from jianti_adapters.db.enums import (
    AnswerStatus,
    AssetKind,
    AssetRole,
    DocumentStatus,
    QuestionStatus,
    QuestionType,
    TagSource,
    VariationCandidateStatus,
    VariationDiagramMode,
    VariationQualityMode,
    VariationRunStatus,
)
from jianti_adapters.db.models.bank import (
    Question,
    QuestionAsset,
    QuestionTag,
    VariationCandidate,
    VariationRun,
)
from jianti_adapters.db.models.ingestion import Document, DocumentSection
from jianti_adapters.models.registry import resolve_profile, visible_profiles
from jianti_core.errors import (
    IdempotencyConflictError,
    InvalidStorageKeyError,
    JiantiError,
    NotFoundError,
    SourceChangedError,
    ValidationError,
    VariationRejectedError,
    VariationRunStateConflictError,
    VariationSourceIneligibleError,
)
from jianti_core.time import now
from jianti_core.types import TenantContext
from jianti_domains.bank.diagrams import render_question_diagram_svg
from jianti_domains.bank.profile import allowed_variation_tags
from jianti_domains.bank.provenance import is_variation_question
from jianti_domains.bank.variation_hash import variation_source_hash
from jianti_domains.bank.variation_prompts import PromptSource
from jianti_domains.bank.variation_rules import (
    ReviewRecord,
    RuleContext,
    ValidatedVariation,
    VariationRuleError,
    parse_stored_review,
    validate_variations,
)
from jianti_domains.bank.variations import (
    GENERATED_DOCUMENT_MIME,
    STALE_RUN_AFTER,
    VariationOutcome,
    VariationParams,
    ineligibility_reason,
    run_variation_workflow,
    summarize_outcome,
)
from jianti_domains.billing.access import ProfileOwnership, can_view_profile
from jianti_domains.ingestion.prompts import page_label
from jianti_domains.model_calls import ModelImage, ResolvedModelProfile
from jianti_domains.ports import ModelPort, StoragePort
from jianti_domains.storage_keys import bucket_for, generated_key, parse_key
from jianti_domains.taxonomy import stage_from_grade

#: 僵尸运行被扫成 ``failed`` 时写进 ``error`` 的文案（全局约束，照旧）。
STALE_RUN_ERROR: Final[str] = "生成进程意外中断，请重新发起"
#: 同时写进 ``result_json.error_code``（``VariationRunOut.errorCode``）的稳定码——扫描不是一次抛出的
#: ``JiantiError``，没有异常类可取 ``code``；前端据它区分「中断」与模型 / 规则层的失败。
STALE_RUN_ERROR_CODE: Final[str] = "variation_run_interrupted"

#: 还在跑的三个阶段——只有它们会变成僵尸。
_ACTIVE_STATUSES: Final = (
    VariationRunStatus.GENERATING,
    VariationRunStatus.VALIDATING,
    VariationRunStatus.REVIEWING,
)

#: 这几种状态的运行才带候选（§4.2：``candidates`` 只在 ``awaiting_teacher`` / ``complete`` /
#: ``cancelled`` 时非空）。
CANDIDATE_STATUSES: Final = frozenset(
    {VariationRunStatus.AWAITING_TEACHER, VariationRunStatus.COMPLETE, VariationRunStatus.CANCELLED}
)

#: 原题题图（含材料图）上限（全局约束：≤ 4 张、单张 ≤ 8 MB、jpeg/png/webp；照旧
#: ``lib/variation-workflow.ts``）。
MAX_SOURCE_IMAGES: Final[int] = 4
MAX_SOURCE_IMAGE_BYTES: Final[int] = 8 * 1024 * 1024
#: 扩展名 → media type（旧 ``contentTypeForKey`` 里被放行的三种图片格式）。
_IMAGE_MEDIA_TYPES: Final[dict[str, str]] = {
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "png": "image/png",
    "webp": "image/webp",
}

#: 前置校验不通过的文案（旧 ``app/api/questions/[questionId]/variations/route.ts`` 与
#: ``lib/variation-workflow.ts::sourceImages`` 逐字照抄；``answer_missing`` 是新系统的，指向答案补录）。
_INELIGIBLE_MESSAGES: Final[dict[str, str]] = {
    "not_approved": "原题不存在或尚未入库",
    "needs_review": "请先完成人工核对，再基于这道题生成变式",
    "is_variation": "为避免知识点逐代漂移，暂不支持继续改写 AI 变式题",
    "answer_missing": "本题暂无答案，无法生成变式。可先通过答案补录补齐",
    "too_many_images": "原题包含超过 4 张题图，请先精简题图后再生成变式",
    "image_missing": "原题题图文件缺失，无法安全生成依赖图形的变式题",
    "image_unsupported": "原题包含不支持的题图格式",
    "image_too_large": "原题单张题图超过 8 MB，无法发送给模型",
}

#: 失败运行的 ``error`` 截断长度（§4.3）；非 ``JiantiError``（程序缺陷）不把内部异常文本暴露给教师。
_MAX_ERROR_LENGTH: Final[int] = 1000
_UNEXPECTED_ERROR: Final[str] = "变式题工作流失败"
#: 本请求要写阶段 / 结果时，运行已经不在跑（多半是轮询的 GET 把它判成了僵尸）。
_RUN_NOT_ACTIVE: Final[str] = "这批变式题已被判定为生成中断，本批候选题未保存，请重新发起"

#: 一次最多采用几道（§4.1 ``candidateIds[1..3]``；路由的请求模型先拦一道，服务层再兜一次）。
MAX_ACCEPTED_CANDIDATES: Final[int] = 3
#: quick 模式没有审校分数时的置信度（全局约束）；reviewed 模式 = ``score / 100``。
QUICK_CONFIDENCE: Final[float] = 0.85
#: 合成文档（全局约束、§4.3）：名字 ``AI 变式 · {原文档名}`` 截到 180 字；唯一一节的标签。
GENERATED_DOCUMENT_PREFIX: Final[str] = "AI 变式 · "
MAX_GENERATED_DOCUMENT_NAME: Final[int] = 180
GENERATED_SECTION_LABEL: Final[str] = "AI 变式"
#: 变式题没有原卷：题目与题图的框都是「整页」（旧实现的 ``{x:0, y:0, width:100, height:100}``）。
_FULL_PAGE_BBOX: Final[dict[str, int]] = {"x": 0, "y": 0, "width": 100, "height": 100}
#: 题图 DSL 的画布（全局约束 720×480）= 栅格化出的 PNG 尺寸。
_DIAGRAM_WIDTH: Final[int] = 720
_DIAGRAM_HEIGHT: Final[int] = 480


@dataclass(frozen=True, slots=True)
class StartVariationRequest:
    question_id: UUID
    params: VariationParams
    idempotency_key: str
    generator_profile_id: UUID | None
    reviewer_profile_id: UUID | None


# ── 僵尸扫描与按键 / 按 id 读取 ─────────────────────────────────────────────


def _rowcount(result: object) -> int:
    return cast("CursorResult[Any]", result).rowcount or 0


async def sweep_stale_runs(
    session: AsyncSession, *, tenant_id: UUID, idempotency_key: str | None = None, run_id: UUID | None = None
) -> int:
    """本租户（可再按键 / 按 id 收窄）还在跑、但 ``updated_at`` 早于 15 分钟前的运行 → ``failed``

    （``error = STALE_RUN_ERROR``，``result_json.error_code = STALE_RUN_ERROR_CODE``）。

    先按条件取出候选行（id + 当时的 ``result_json``），再逐行做一条**带同样条件**的 ``UPDATE``——
    ``error_code`` 要合并进原有的 ``result_json``（阶段记录不能丢），PostgreSQL 与测试用的 SQLite 的 JSON
    合并写法不同，放在应用侧合并；两步之间运行若刚写过阶段（``updated_at`` 变新）或已经结束，第二步的
    条件不再成立、这一行不动。时间在应用侧算好（``jianti_core.time.now()``，带时区）作为参数绑定，与
    ``timestamptz`` 列比较——不混用数据库时钟（R4）。返回被扫掉的行数；调用方负责提交。
    """
    moment = now()
    conditions: list[ColumnElement[bool]] = [
        VariationRun.tenant_id == tenant_id,
        VariationRun.status.in_(_ACTIVE_STATUSES),
        VariationRun.updated_at < moment - STALE_RUN_AFTER,
    ]
    if idempotency_key is not None:
        conditions.append(VariationRun.idempotency_key == idempotency_key)
    if run_id is not None:
        conditions.append(VariationRun.id == run_id)
    candidates = select(VariationRun.id, VariationRun.result_json).where(*conditions)
    stale = (await session.execute(candidates)).all()
    swept = 0
    for stale_id, data in stale:
        result = await session.execute(
            update(VariationRun)
            .where(VariationRun.id == stale_id, *conditions)
            .values(
                status=VariationRunStatus.FAILED,
                error=STALE_RUN_ERROR,
                completed_at=moment,
                updated_at=moment,
                result_json={**(data or {}), "error_code": STALE_RUN_ERROR_CODE},
            )
            .execution_options(synchronize_session=False)
        )
        swept += _rowcount(result)
    return swept


async def _run_by_key(session: AsyncSession, tenant_id: UUID, idempotency_key: str) -> VariationRun | None:
    # ``populate_existing``：扫僵尸是一条不同步 identity map 的 UPDATE，同一个 session 里先前取过的
    # 运行必须重读。
    return (
        await session.execute(
            select(VariationRun)
            .where(VariationRun.tenant_id == tenant_id, VariationRun.idempotency_key == idempotency_key)
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()


async def _run_by_id(session: AsyncSession, tenant_id: UUID, run_id: UUID) -> VariationRun | None:
    return (
        await session.execute(
            select(VariationRun)
            .where(VariationRun.tenant_id == tenant_id, VariationRun.id == run_id)
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()


async def get_variation_run(session: AsyncSession, *, tenant_id: UUID, run_id: UUID) -> VariationRun | None:
    """``getVariationRun``：先对这一条运行做僵尸判定并提交（R17），再读；不存在或不属于本租户 → ``None``。"""
    await sweep_stale_runs(session, tenant_id=tenant_id, run_id=run_id)
    await session.commit()
    return await _run_by_id(session, tenant_id, run_id)


async def get_variation_run_by_key(
    session: AsyncSession, *, tenant_id: UUID, idempotency_key: str
) -> VariationRun | None:
    """``getVariationRunByKey``：前端在 POST 期间按幂等键轮询（R1）；同样先扫这一条的僵尸（R17）。"""
    await sweep_stale_runs(session, tenant_id=tenant_id, idempotency_key=idempotency_key)
    await session.commit()
    return await _run_by_key(session, tenant_id, idempotency_key)


def _replay(existing: VariationRun) -> tuple[VariationRun, bool]:
    """同键已有运行：``awaiting_teacher`` → 缓存返回；其余状态 → 409，文案照旧四句。"""
    if existing.status is VariationRunStatus.AWAITING_TEACHER:
        return existing, True
    if existing.status is VariationRunStatus.FAILED:
        message = existing.error or "上次生成失败，请重新发起"
    elif existing.status is VariationRunStatus.CANCELLED:
        message = "这批候选题已经放弃，请重新发起"
    elif existing.status is VariationRunStatus.COMPLETE:
        message = "这批候选题已经处理完成"
    else:
        message = "同一批变式题正在生成，请稍候"
    raise IdempotencyConflictError(message, run_id=existing.id, status=existing.status.value)


# ── 前置校验、题图、模型、允许标签 ──────────────────────────────────────────


def _ineligible(reason: str) -> VariationSourceIneligibleError:
    return VariationSourceIneligibleError(_INELIGIBLE_MESSAGES[reason], reason=reason)


def source_ineligibility(source: VariationSourceRow) -> str | None:
    """``ineligibility_reason`` 的四条（R25 在题库里 / 待复核 / 本身是变式 / 无答案），输入从快照行翻译。"""
    question = source.question
    return ineligibility_reason(
        in_bank=source.in_bank,
        needs_human_review=question.needs_human_review,
        is_variation=is_variation_question(
            parent_question_id=question.parent_question_id,
            parent_external_id=question.parent_external_id,
            variation_kind=question.variation_kind,
            variation_review=question.variation_review,
        ),
        answer_status=question.answer_status.value,
    )


async def load_source_images(
    storage: StoragePort, source: VariationSourceRow, *, tenant_id: UUID
) -> tuple[ModelImage, ...]:
    """把原题要喂给模型的图读成 ``ModelImage``（R9）；不满足条件 → ``variation_source_ineligible``
    （照旧的顺序）：

    张数 > 4 → ``too_many_images``；逐张：没有对象 key → ``image_missing``；扩展名不是 jpeg/png/webp →
    ``image_unsupported``；key 不合语法或对象不存在 → ``image_missing``；> 8 MB → ``image_too_large``。
    先 ``stat()`` 再读：``get_bytes(max_bytes=...)`` 是**截断**不是拒绝，靠它发现超限会把半张图发给模型。
    """
    refs = source.image_assets
    if len(refs) > MAX_SOURCE_IMAGES:
        raise _ineligible("too_many_images")
    images: list[ModelImage] = []
    for ref in refs:
        key = ref.key
        if not key:
            raise _ineligible("image_missing")
        extension = key.rsplit(".", 1)[-1].lower() if "." in key else ""
        media_type = _IMAGE_MEDIA_TYPES.get(extension)
        if media_type is None:
            raise _ineligible("image_unsupported")
        try:
            # 桶按原题**自己的**租户推：平台公共题的图在公开桶（A5b）。
            bucket = bucket_for(parse_key(key), tenant_id=source.question.tenant_id)
        except InvalidStorageKeyError:
            raise _ineligible("image_missing") from None
        stat = await storage.stat(key, bucket=bucket)
        if stat is None:
            raise _ineligible("image_missing")
        if stat.size > MAX_SOURCE_IMAGE_BYTES:
            raise _ineligible("image_too_large")
        data = await storage.get_bytes(key, bucket=bucket, max_bytes=MAX_SOURCE_IMAGE_BYTES)
        images.append(
            ModelImage(
                label=page_label(ref.page_number),
                media_type=media_type,
                data_base64=base64.b64encode(data).decode("ascii"),
            )
        )
    return tuple(images)


async def _pick_profile(
    session: AsyncSession, ctx: TenantContext, requested_id: UUID | None, *, requires_vision: bool
) -> ResolvedModelProfile:
    """R15：指定了就先过可见性（跨租户 / 别人的个人配置一律 404，照 ``routers/models.py`` 的

    ``_get_visible_row``），再走 ``resolve_profile``（停用 / 不支持图片等拒绝理由在那里）；没指定 →
    租户默认 → 平台池默认。
    """
    if requested_id is not None:
        rows = await visible_profiles(session, ctx.tenant_id)
        row = next((candidate for candidate in rows if candidate.id == requested_id), None)
        ownership = (
            None
            if row is None
            else ProfileOwnership(tenant_id=row.tenant_id, scope=row.scope, created_by=row.created_by)
        )
        if ownership is None or not can_view_profile(ctx, ownership):
            raise NotFoundError()
    return await resolve_profile(
        session, tenant_id=ctx.tenant_id, requested_id=requested_id, requires_vision=requires_vision
    )


async def allowed_tags_for(
    session: AsyncSession, *, tenant_id: UUID, subject: str | None, grade: str | None
) -> tuple[str, ...]:
    """命题模型可选的标签（旧 ``getTagCatalog``）：情境预置标签 + 平台租户与本租户 ``tag_catalog`` 里同学科

    同学段的在用标签（阶段 14 D2；已停用的名字从结果里去掉）。学段 = ``stage_from_grade(文档年级)``；自定义目录按码点排序（旧 ``ORDER BY
    name`` 是 SQLite 二进制序，R12）；学科为空时自定义目录取不到（旧 ``subject = NULL`` 不匹配任何
    行），预置标签按数学（旧实现未知学科回落数学）。
    """
    stage = stage_from_grade(grade)
    custom: list[str] = []
    retired: tuple[str, ...] = ()
    if subject:
        catalog = (await load_catalog_vocabulary(session, tenant_id=tenant_id, stage=stage, subject=subject)).get(
            subject
        )
        if catalog is not None:
            custom, retired = list(catalog.active), catalog.retired
    profile = await load_teacher_profile(session, tenant_id=tenant_id)
    return allowed_variation_tags(subject or "数学", stage, profile, custom, retired)


# ── 运行的状态写入 ─────────────────────────────────────────────────────────


def _stage_entry(stage: VariationRunStatus) -> dict[str, str]:
    return {"stage": stage.value, "at": now().isoformat()}


class _RunWriter:
    """本请求对自己这条运行的全部写入——**只在它还在跑时才写**（``status IN (generating, validating,

    reviewing)``）。生成是同步长请求，期间轮询的 GET 可能已经把超过 15 分钟没更新的它扫成 ``failed``（R17）；
    这时本请求不能再把它写成下一个阶段或 ``awaiting_teacher``（复活一条已经对教师显示为失败的运行）。每次写
    都是一条带状态条件的 ``UPDATE``（PostgreSQL 上它还锁住这一行直到提交，与扫僵尸的 ``UPDATE`` 互斥），
    没写中 → ``VariationRunStateConflictError``（``status`` = 当前状态）。

    运行在跑期间本请求是它唯一的写入方，``result_json`` 的最新内容就记在这里，每次整份写回（JSON 列没有可变
    追踪，也不必先读）。运行插入时已经记了 ``generating``，工作流开头那次 ``on_stage(GENERATING)`` 不重复记。
    """

    def __init__(self, session: AsyncSession, run: VariationRun) -> None:
        self._session = session
        self._tenant_id = run.tenant_id
        self._run_id = run.id
        self._status = run.status
        self._data: dict[str, Any] = dict(run.result_json or {})

    def _update_active(self, **values: Any) -> Any:
        return (
            update(VariationRun)
            .where(
                VariationRun.tenant_id == self._tenant_id,
                VariationRun.id == self._run_id,
                VariationRun.status.in_(_ACTIVE_STATUSES),
            )
            .values(**values, updated_at=now())
            .execution_options(synchronize_session=False)
        )

    async def _write_if_active(self, **values: Any) -> None:
        if _rowcount(await self._session.execute(self._update_active(**values))) == 1:
            return
        current = (
            await self._session.execute(select(VariationRun.status).where(VariationRun.id == self._run_id))
        ).scalar_one_or_none()
        raise VariationRunStateConflictError(
            _RUN_NOT_ACTIVE, status=current.value if current is not None else None
        )

    async def stage(self, stage: VariationRunStatus) -> None:
        """工作流的 ``on_stage``：写 ``status`` + 追加 ``stage_history`` 并提交（前端轮询读得到）。"""
        history = list(self._data.get("stage_history") or [])
        if self._status is stage and history and history[-1].get("stage") == stage.value:
            return
        data = {**self._data, "stage_history": [*history, _stage_entry(stage)]}
        await self._write_if_active(status=stage, result_json=data)
        await self._session.commit()
        self._status, self._data = stage, data

    async def finish(self, outcome: VariationOutcome) -> None:
        """运行 → ``awaiting_teacher`` + 候选落库，同一个事务（先写运行：没写中就一道候选都不插）。

        两个模型 id 用工作流实际用到的配置回写（旧实现如此；没指定审校模型时审校走命题同一配置，R15）。
        """
        data = {**self._data, **summarize_outcome(outcome)}
        await self._write_if_active(
            status=VariationRunStatus.AWAITING_TEACHER,
            generator_profile_id=outcome.generator_profile_id,
            reviewer_profile_id=outcome.reviewer_profile_id,
            result_json=data,
            completed_at=now(),
        )
        pairs = zip(outcome.variations, outcome.reviews, strict=True)
        for ordinal, (variation, review) in enumerate(pairs, start=1):
            self._session.add(
                VariationCandidate(
                    tenant_id=self._tenant_id,
                    run_id=self._run_id,
                    ordinal=ordinal,
                    content_json=variation.to_content_json(),
                    review_json=review.to_json(),
                    status=VariationCandidateStatus.AWAITING_TEACHER,
                )
            )
        await self._session.commit()
        self._status, self._data = VariationRunStatus.AWAITING_TEACHER, data

    async def fail(
        self,
        *,
        message: str,
        code: str,
        rejected_candidate_count: int | None = None,
        rejected_reasons: Sequence[str] | None = None,
    ) -> None:
        """失败收尾（调用方已回滚）：同样只写还在跑的运行——已被扫成 ``failed`` 的，保留扫描写下的原因。

        ``rejected_candidate_count``/``rejected_reasons`` 只在异常是 ``VariationRejectedError``
        时由调用方传入（``exc.rejected_candidate_count``/``exc.all_rejected_reasons``，完整、不截断
        ——HTTP 422 响应体的 ``extra.rejected`` 截到两条是另一回事，见该异常类 docstring）；写进
        ``result_json`` 时用与成功路径（``summarize_outcome``）**同样的键名**，``_workflow_out``
        （``variation_schemas.py``）不区分运行是成功还是失败，两条路径必须共用同一套键才能读到值
        （final-fix Task 5，A-Minor-2：此前失败的运行永远报 ``rejectedCandidateCount: 0``）。
        """
        data = {**self._data, "error_code": code}
        if rejected_candidate_count is not None:
            data["rejected_candidate_count"] = rejected_candidate_count
            data["rejected_reasons"] = list(rejected_reasons or ())
        await self._session.execute(
            self._update_active(
                status=VariationRunStatus.FAILED,
                error=message[:_MAX_ERROR_LENGTH],
                completed_at=now(),
                result_json=data,
            )
        )


# ── 生成 ─────────────────────────────────────────────────────────────────


async def start_variation_run(
    session: AsyncSession,
    *,
    ctx: TenantContext,
    model: ModelPort,
    storage: StoragePort,
    request: StartVariationRequest,
) -> tuple[VariationRun, bool]:
    """同步跑完一次变式生成（R1），返回 ``(运行, 是否缓存重放)``。错误见模块 docstring 与 §4.3。"""
    await sweep_stale_runs(session, tenant_id=ctx.tenant_id, idempotency_key=request.idempotency_key)
    await session.commit()
    existing = await _run_by_key(session, ctx.tenant_id, request.idempotency_key)
    if existing is not None:
        return _replay(existing)

    card_id = await main_question_id_for(session, tenant_id=ctx.tenant_id, question_id=request.question_id)
    source = (
        None
        if card_id is None
        else await load_variation_source(
            session, tenant_id=ctx.tenant_id, question_id=card_id, check_visibility=True, user_id=ctx.user_id
        )
    )
    if source is None and card_id is not None and card_id != request.question_id:
        # 合并组的主版本是别的老师的私人题、对调用方不可见：退回到调用方自己请求的那道（A5b）。
        source = await load_variation_source(
            session,
            tenant_id=ctx.tenant_id,
            question_id=request.question_id,
            check_visibility=True,
            user_id=ctx.user_id,
        )
    if source is None:
        raise NotFoundError()
    reason = source_ineligibility(source)
    if reason is not None:
        raise _ineligible(reason)
    images = await load_source_images(storage, source, tenant_id=ctx.tenant_id)

    params = request.params
    generator = await _pick_profile(session, ctx, request.generator_profile_id, requires_vision=bool(images))
    reviewer: ResolvedModelProfile | None = None
    if params.quality_mode is not VariationQualityMode.QUICK and request.reviewer_profile_id is not None:
        reviewer = await _pick_profile(
            session, ctx, request.reviewer_profile_id, requires_vision=bool(images)
        )
    allowed = await allowed_tags_for(
        session, tenant_id=ctx.tenant_id, subject=source.subject, grade=source.document.grade
    )

    snapshot = source.snapshot
    source_id = source.question.id
    document_id = source.document.id
    prompt_source = PromptSource(
        type=snapshot.type,
        stem=snapshot.stem,
        options=list(snapshot.options or []),
        answer=snapshot.answer,
        analysis=snapshot.analysis,
        tags=list(snapshot.tags),
        has_images=bool(images),
        material=source.material_content,
    )
    rules = RuleContext(
        source_type=snapshot.type,
        source_stem=snapshot.stem,
        allowed_tags=allowed,
        fallback_tags=tuple(snapshot.tags),
        allow_diagrams=params.diagram_mode is VariationDiagramMode.AUTO,
    )

    # 检查点 ①：运行行（含创建时的哈希）先落库。
    run = VariationRun(
        tenant_id=ctx.tenant_id,
        created_by=ctx.user_id,
        source_question_id=source_id,
        source_snapshot_hash=variation_source_hash(snapshot),
        idempotency_key=request.idempotency_key,
        quality_mode=params.quality_mode,
        diagram_mode=params.diagram_mode,
        requested_count=params.count,
        difficulty=params.difficulty,
        focus=params.focus,
        instructions=params.instructions,
        generator_profile_id=generator.profile_id,
        reviewer_profile_id=reviewer.profile_id if reviewer is not None else None,
        status=VariationRunStatus.GENERATING,
        result_json={"stage_history": [_stage_entry(VariationRunStatus.GENERATING)]},
    )
    source_hash = run.source_snapshot_hash
    session.add(run)
    try:
        await session.commit()
    except IntegrityError:
        # 并发同键：对方先插入了——回到重放判定（对方多半还在跑 → 409 进行中）。回查不到说明撞的不是这条
        # 唯一约束（或对方已被删）——原样抛出，不冒认（同 ``jianti_adapters.bank.tags.insert_tag``）。
        await session.rollback()
        existing = await _run_by_key(session, ctx.tenant_id, request.idempotency_key)
        if existing is None:
            raise
        return _replay(existing)
    writer = _RunWriter(session, run)

    try:
        outcome = await run_variation_workflow(
            model=model,
            source=prompt_source,
            params=params,
            rules=rules,
            images=images,
            generator=generator,
            reviewer=reviewer,
            document_id=document_id,
            on_stage=writer.stage,
        )
        # 检查点 ②：按创建时记下的原题重读（生成期间换了主版本不算变更，R20）。
        current = await load_variation_source(
            session,
            tenant_id=ctx.tenant_id,
            question_id=source_id,
            check_visibility=True,
            user_id=ctx.user_id,
        )
        if (
            current is None
            or source_ineligibility(current) is not None
            or variation_source_hash(current.snapshot) != source_hash
        ):
            raise SourceChangedError("生成期间原题发生变化，本批候选题未保存，请重新生成")
        await writer.finish(outcome)
    except Exception as exc:
        # 回滚会让 ``run`` 过期（再读属性就是一次隐式 IO）——失败收尾只用 ``writer`` 里记下的 id 与状态。
        await session.rollback()
        if isinstance(exc, JiantiError):
            message, code = str(exc), exc.code
        else:
            message, code = _UNEXPECTED_ERROR, JiantiError.code
        # 规则层拒绝（too_few_candidates / review_below_threshold）额外带着完整的淘汰计数与
        # 原因——`fail()` 把它们写进 result_json，`GET /variation-runs/...` 才能报出真实的
        # `workflow.rejectedCandidateCount`/`rejectedReasons`，不是恒为 0（final-fix Task 5）。
        if isinstance(exc, VariationRejectedError):
            await writer.fail(
                message=message,
                code=code,
                rejected_candidate_count=exc.rejected_candidate_count,
                rejected_reasons=exc.all_rejected_reasons,
            )
        else:
            await writer.fail(message=message, code=code)
        await session.commit()
        raise
    # 全部写入都是不同步 identity map 的 ``UPDATE``——重读一次，回执与库里一致。
    await session.refresh(run)
    return run, False


# ── 采用与放弃 ─────────────────────────────────────────────────────────────


async def _load_run(
    session: AsyncSession, *, tenant_id: UUID, run_id: UUID, lock: bool = False
) -> VariationRun | None:
    """本租户的一条运行；``lock=True`` 时 ``SELECT ... FOR UPDATE``（采用 / 放弃互斥，同一批只处理一次）。

    ``populate_existing``：锁住之后读到的必须是库里的最新值，不是同一个 session 预检时留在 identity map
    里的那份。
    """
    stmt = (
        select(VariationRun)
        .where(VariationRun.tenant_id == tenant_id, VariationRun.id == run_id)
        .execution_options(populate_existing=True)
    )
    if lock:
        stmt = stmt.with_for_update()
    return (await session.execute(stmt)).scalar_one_or_none()


async def _run_candidates(session: AsyncSession, run: VariationRun) -> list[VariationCandidate]:
    return list(
        (
            await session.execute(
                select(VariationCandidate)
                .where(VariationCandidate.tenant_id == run.tenant_id, VariationCandidate.run_id == run.id)
                .order_by(VariationCandidate.ordinal)
                .execution_options(populate_existing=True)
            )
        ).scalars()
    )


def _ensure_acceptable(run: VariationRun) -> None:
    if run.status is VariationRunStatus.COMPLETE:
        raise VariationRunStateConflictError("这批候选题已经入库", status=run.status.value)
    if run.status is not VariationRunStatus.AWAITING_TEACHER:
        raise VariationRunStateConflictError("这批候选题当前不可采用", status=run.status.value)


def _pick_candidates(
    run: VariationRun,
    candidates: Sequence[VariationCandidate],
    candidate_ids: Sequence[UUID],
    *,
    message: str,
) -> list[VariationCandidate]:
    """按 ``candidate_ids`` 的顺序取本批候选；任何一个不存在、不属于本批或已不在等待教师处理 → 409。"""
    by_id = {candidate.id: candidate for candidate in candidates}
    selected = [by_id.get(candidate_id) for candidate_id in candidate_ids]
    picked = [
        candidate
        for candidate in selected
        if candidate is not None and candidate.status is VariationCandidateStatus.AWAITING_TEACHER
    ]
    if len(picked) != len(candidate_ids):
        raise VariationRunStateConflictError(message, status=run.status.value)
    return picked


def _source_differs(source: VariationSourceRow, expected_hash: str) -> bool:
    """原题不再适合作为变式来源（离开题库 / 待复核 / 变式 / 无答案），或内容哈希与生成时记下的不同。"""
    return source_ineligibility(source) is not None or variation_source_hash(source.snapshot) != expected_hash


def _revalidate(
    candidates: Sequence[VariationCandidate], rules: RuleContext
) -> tuple[list[ValidatedVariation], list[ReviewRecord]]:
    """落库的候选再过一遍完整规则层与审校记录校验（旧实现同样在采用时重跑 ``parseVariationModelContent``）：

    候选区的行不是事务里刚生成的，任何一道改坏了都不该原样入库。不合格 → 422 ``variation_rejected``。
    """
    try:
        variations = validate_variations(
            [candidate.content_json for candidate in candidates], count=len(candidates), rules=rules
        )
        reviews = [parse_stored_review(candidate.review_json) for candidate in candidates]
    except VariationRuleError as err:
        raise VariationRejectedError(err.message, rule=err.code, rejected=[]) from err
    return variations, reviews


def _render_diagram(diagram: dict[str, Any]) -> bytes:
    return render_diagram_png(render_question_diagram_svg(diagram))


async def _delete_objects(storage: StoragePort, keys: Sequence[str], *, tenant_id: UUID) -> None:
    """两阶段清理的第二阶段：尽力删，一个删不掉不影响其余（残留的交给 ``gc-objects``）。"""
    await asyncio.gather(
        *(storage.delete(key, bucket=bucket_for(parse_key(key), tenant_id=tenant_id)) for key in keys),
        return_exceptions=True,
    )


def _confidence(review: ReviewRecord) -> float:
    return QUICK_CONFIDENCE if review.score is None else review.score / 100


async def _write_promoted(
    session: AsyncSession,
    *,
    ctx: TenantContext,
    run: VariationRun,
    source: VariationSourceRow,
    document_id: UUID,
    question_ids: Sequence[UUID],
    variations: Sequence[ValidatedVariation],
    reviews: Sequence[ReviewRecord],
    diagram_keys: dict[UUID, str],
) -> None:
    """合成文档 + 它唯一的一节 + ``approved`` 题目、标签与题图（§4.3）。事务里只有数据库写入。

    变式题**不进合并组**（R21）：不调用 ``enter_bank*``，``fingerprint`` / ``merge_group_id`` 留空——它们是
    新题，不该与任何原卷题合并。``approved`` 写入由 0002 触发器兜底 ``needs_human_review = false``，这里也
    显式写上。显式分步 ``flush``：这几张表之间没有 ORM relationship，插入顺序不交给工作单元去猜。
    """
    tenant_id = ctx.tenant_id
    origin = source.document
    moment = now()
    session.add(
        Document(
            id=document_id,
            tenant_id=tenant_id,
            created_by=ctx.user_id,
            name=f"{GENERATED_DOCUMENT_PREFIX}{origin.name}"[:MAX_GENERATED_DOCUMENT_NAME],
            mime_type=GENERATED_DOCUMENT_MIME,
            status=DocumentStatus.COMPLETE,
            page_count=0,
            source_removed_at=moment,
            subject=source.subject,
            grade=origin.grade,
            source_year=origin.source_year,
            source_exam_type=origin.source_exam_type,
            source_region=origin.source_region,
            source_textbook=origin.source_textbook,
            source_school=origin.source_school,
        )
    )
    await session.flush()
    section = DocumentSection(
        tenant_id=tenant_id,
        document_id=document_id,
        ordinal=0,
        label=GENERATED_SECTION_LABEL,
        subject=source.subject,
    )
    session.add(section)
    await session.flush()

    for index, (question_id, variation, review) in enumerate(
        zip(question_ids, variations, reviews, strict=True), start=1
    ):
        session.add(
            Question(
                id=question_id,
                tenant_id=tenant_id,
                document_id=document_id,
                section_id=section.id,
                created_by=ctx.user_id,
                number=str(index),
                type=QuestionType(variation.type),
                stem=variation.stem,
                options=[{"key": option.key, "content": option.content} for option in variation.options],
                answer=variation.answer,
                analysis=variation.analysis,
                answer_status=AnswerStatus.PRESENT,
                page_number=1,
                bbox=dict(_FULL_PAGE_BBOX),
                status=QuestionStatus.APPROVED,
                needs_human_review=False,
                confidence=_confidence(review),
                score=0,
                # 平台公共题的文件夹属于平台租户，不带过来。
                folder_id=source.question.folder_id if source.question.tenant_id == tenant_id else None,
                parent_question_id=source.question.id,
                variation_kind=f"{run.difficulty}:{variation.change_note}",
                variation_review_status=review.status,
                variation_review=review.to_json(),
            )
        )
    await session.flush()

    for question_id, variation in zip(question_ids, variations, strict=True):
        # R13：标签是命题模型从允许目录里挑的（缺失时回落原题标签）——``source = ai``。
        for tag in await get_or_create_tags(session, tenant_id=tenant_id, names=list(variation.tags)):
            session.add(
                QuestionTag(tenant_id=tenant_id, question_id=question_id, tag_id=tag.id, source=TagSource.AI)
            )
        key = diagram_keys.get(question_id)
        if key is not None and variation.diagram is not None:
            session.add(
                QuestionAsset(
                    tenant_id=tenant_id,
                    question_id=question_id,
                    page_id=None,
                    kind=AssetKind.FIGURE if variation.diagram["kind"] == "geometry" else AssetKind.GRAPH,
                    role=AssetRole.QUESTION,
                    label=str(variation.diagram["altText"]),
                    source_key=key,
                    crop_key=key,
                    source=None,
                    native_width=_DIAGRAM_WIDTH,
                    native_height=_DIAGRAM_HEIGHT,
                    bbox=dict(_FULL_PAGE_BBOX),
                    position=0,
                )
            )
    await session.flush()


async def accept_variation_candidates(
    session: AsyncSession,
    *,
    ctx: TenantContext,
    storage: StoragePort,
    run_id: UUID,
    candidate_ids: Sequence[UUID],
) -> tuple[VariationRun, list[UUID]]:
    """``acceptVariationCandidates``：把一批候选里的 1~3 道（按 ``candidate_ids`` 的顺序）采用入题库。

    返回 ``(运行, 新题 id)``，新题 id 与 ``candidate_ids`` 一一对应。错误：运行不存在（或不属于本租户）404；
    运行已入库 / 不在等待教师处理 / 候选不属于本批或已处理 / 被并发请求抢先处理 → 409
    ``variation_run_state_conflict``（``extra.status``）；原题被删、变了或离开题库 → 409 ``source_changed``；
    候选没过规则层复验 → 422 ``variation_rejected``。任何失败都不留下合成文档、题目或 PNG。
    """
    distinct = len(set(candidate_ids)) == len(candidate_ids)
    if not (distinct and 1 <= len(candidate_ids) <= MAX_ACCEPTED_CANDIDATES):
        raise ValidationError("请选择 1–3 道不重复的候选题入库")
    tenant_id = ctx.tenant_id

    # ── 预检（不加锁）：先挡掉明显不能采用的请求，再做规则层复验；这一步只读。
    run = await _load_run(session, tenant_id=tenant_id, run_id=run_id)
    if run is None:
        raise NotFoundError()
    _ensure_acceptable(run)
    source_id = run.source_question_id
    if source_id is None:
        raise SourceChangedError("原题已不存在，无法采用本批候选题")
    selected = _pick_candidates(
        run, await _run_candidates(session, run), candidate_ids, message="候选题不存在、已处理或不属于本批次"
    )
    expected_hash = run.source_snapshot_hash
    source = await load_variation_source(
        session, tenant_id=tenant_id, question_id=source_id, check_visibility=True, user_id=ctx.user_id
    )
    if source is None or _source_differs(source, expected_hash):
        raise SourceChangedError("原题在生成后发生了变化，请放弃本批并重新生成")
    snapshot = source.snapshot
    rules = RuleContext(
        source_type=snapshot.type,
        source_stem=snapshot.stem,
        allowed_tags=await allowed_tags_for(
            session, tenant_id=tenant_id, subject=source.subject, grade=source.document.grade
        ),
        fallback_tags=tuple(snapshot.tags),
        # 采用时复验：题图照常解析，引用了题图却没有题图的仍然拒绝（生成时的 diagram_mode 已经筛过一次）。
        allow_diagrams=None,
    )
    variations, reviews = _revalidate(selected, rules)
    # 结束预检的只读事务：写对象存储期间不占着数据库事务（事务里不做 IO，§4.4）。``expire_on_commit=False``，
    # 上面读到的对象仍可用；下面锁内会全部重读。
    await session.commit()

    document_id = uuid4()
    question_ids = [uuid4() for _ in variations]
    stored: list[str] = []
    committed = False
    try:
        # 第一阶段：事务之前把题图写进存储，记下写过的 key。key 挂在**新**合成文档下（不复用原题的题图 key——
        # 题库读路径按文档归属批量签名，别的文档的 key 会让整页 404）。
        diagram_keys: dict[UUID, str] = {}
        for question_id, variation in zip(question_ids, variations, strict=True):
            if variation.diagram is None:
                continue
            key = generated_key(document_id, question_id)
            png = await asyncio.to_thread(_render_diagram, variation.diagram)
            # 先记 key 再写：写到一半失败的对象也在清理范围里（删一个不存在的对象是空操作）。
            stored.append(key)
            await storage.put_bytes(
                key, png, bucket=bucket_for(parse_key(key), tenant_id=tenant_id), content_type="image/png"
            )
            diagram_keys[question_id] = key

        # 事务：锁运行 → 检查点 ③ → 写入 → 提交。
        locked_run = await _load_run(session, tenant_id=tenant_id, run_id=run_id, lock=True)
        if locked_run is None:
            raise NotFoundError()
        if locked_run.source_question_id is None:
            # 预检之后原题被删：外键把运行的 ``source_question_id`` 置空——这是原题变化，不是状态冲突。
            raise SourceChangedError("原题已不存在，无法采用本批候选题")
        if (
            locked_run.status is not VariationRunStatus.AWAITING_TEACHER
            or locked_run.source_snapshot_hash != expected_hash
            or locked_run.source_question_id != source_id
        ):
            raise VariationRunStateConflictError(
                "本批候选题已被其他操作处理，请刷新题库", status=locked_run.status.value
            )
        # 检查点 ③：``FOR UPDATE`` 锁住原题之后重算哈希，并复查仍在题库里、非待复核、非变式（§3.2）。
        locked_source = await load_variation_source(
            session,
            tenant_id=tenant_id,
            question_id=source_id,
            lock=True,
            check_visibility=True,
            user_id=ctx.user_id,
        )
        if locked_source is None or _source_differs(locked_source, expected_hash):
            raise SourceChangedError("原题在采用前发生了变化，请放弃本批并重新生成")
        candidates = await _run_candidates(session, locked_run)
        chosen = _pick_candidates(
            locked_run, candidates, candidate_ids, message="部分候选题已被处理，请刷新题库"
        )

        await _write_promoted(
            session,
            ctx=ctx,
            run=locked_run,
            source=locked_source,
            document_id=document_id,
            question_ids=question_ids,
            variations=variations,
            reviews=reviews,
            diagram_keys=diagram_keys,
        )
        moment = now()
        promoted = dict(zip((candidate.id for candidate in chosen), question_ids, strict=True))
        for candidate in candidates:
            if candidate.id in promoted:
                candidate.status = VariationCandidateStatus.ACCEPTED
                candidate.promoted_question_id = promoted[candidate.id]
                candidate.updated_at = moment
            elif candidate.status is VariationCandidateStatus.AWAITING_TEACHER:
                candidate.status = VariationCandidateStatus.REJECTED
                candidate.updated_at = moment
        locked_run.status = VariationRunStatus.COMPLETE
        locked_run.completed_at = moment
        # JSON 列没有可变追踪：换一个新字典赋值。生成时的可追溯信息保留，追加教师的选择（§4.2）。
        locked_run.result_json = {
            **(locked_run.result_json or {}),
            "accepted_candidate_ids": [str(candidate.id) for candidate in chosen],
            "accepted_at": moment.isoformat(),
        }
        await session.commit()
        committed = True
        return locked_run, question_ids
    finally:
        if not committed:
            # 第二阶段：事务没提交 → 回滚（释放锁），再删掉第一阶段写过的 PNG，不留孤儿对象（§4.4）。
            try:
                await session.rollback()
            finally:
                await _delete_objects(storage, stored, tenant_id=tenant_id)


async def discard_variation_run(session: AsyncSession, *, tenant_id: UUID, run_id: UUID) -> VariationRun:
    """``discardVariationRun``：候选全部 ``rejected``，运行 ``cancelled``、清空 ``error``、记完成时间。

    已 ``cancelled`` → 原样返回（幂等，前端重试安全）；其余不在等待教师处理的状态 → 409
    ``variation_run_state_conflict``。锁住运行行，与并发的采用互斥。
    """
    run = await _load_run(session, tenant_id=tenant_id, run_id=run_id, lock=True)
    if run is None:
        raise NotFoundError()
    if run.status is VariationRunStatus.CANCELLED:
        await session.commit()
        return run
    if run.status is not VariationRunStatus.AWAITING_TEACHER:
        raise VariationRunStateConflictError("这批候选题当前不可放弃", status=run.status.value)
    moment = now()
    for candidate in await _run_candidates(session, run):
        if candidate.status is VariationCandidateStatus.AWAITING_TEACHER:
            candidate.status = VariationCandidateStatus.REJECTED
            candidate.updated_at = moment
    run.status = VariationRunStatus.CANCELLED
    run.error = None
    run.completed_at = moment
    await session.commit()
    return run


__all__ = [
    "CANDIDATE_STATUSES",
    "GENERATED_DOCUMENT_PREFIX",
    "GENERATED_SECTION_LABEL",
    "MAX_ACCEPTED_CANDIDATES",
    "MAX_GENERATED_DOCUMENT_NAME",
    "MAX_SOURCE_IMAGES",
    "MAX_SOURCE_IMAGE_BYTES",
    "QUICK_CONFIDENCE",
    "STALE_RUN_ERROR",
    "STALE_RUN_ERROR_CODE",
    "StartVariationRequest",
    "accept_variation_candidates",
    "allowed_tags_for",
    "discard_variation_run",
    "get_variation_run",
    "get_variation_run_by_key",
    "load_source_images",
    "source_ineligibility",
    "start_variation_run",
    "sweep_stale_runs",
]
