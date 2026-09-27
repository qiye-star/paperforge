"""变式生成的应用服务（docs/rebuild/11 §2.1/§3/§4，Task 9）：前置校验、幂等、僵尸扫描、检查点 ①②、阶段可追溯。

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
记 code）再抛出（§4.3）；已经不在跑的运行（被扫成 ``failed``）保留扫描写下的原因。

模型调用可能持续几分钟：调用方传进来的 ``model`` 应当是 ``jianti_api.deps.scoped_model``（配额 / 用量
各开短会话），本服务自己在每次模型调用之前都已提交、不留未结束的事务。
"""

from __future__ import annotations

import base64
from dataclasses import dataclass
from typing import Any, Final, cast
from uuid import UUID

from sqlalchemy import ColumnElement, CursorResult, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.bank.question_groups import main_question_id_for
from jianti_adapters.bank.search_repository import load_teacher_profile
from jianti_adapters.bank.snapshots import VariationSourceRow, load_variation_source
from jianti_adapters.db.enums import (
    VariationCandidateStatus,
    VariationDiagramMode,
    VariationQualityMode,
    VariationRunStatus,
)
from jianti_adapters.db.models.bank import TagCatalog, VariationCandidate, VariationRun
from jianti_adapters.models.registry import resolve_profile, visible_profiles
from jianti_core.errors import (
    IdempotencyConflictError,
    InvalidStorageKeyError,
    JiantiError,
    NotFoundError,
    SourceChangedError,
    VariationRunStateConflictError,
    VariationSourceIneligibleError,
)
from jianti_core.time import now
from jianti_core.types import TenantContext
from jianti_domains.bank.profile import allowed_variation_tags
from jianti_domains.bank.provenance import is_variation_question
from jianti_domains.bank.variation_hash import variation_source_hash
from jianti_domains.bank.variation_prompts import PromptSource
from jianti_domains.bank.variation_rules import RuleContext
from jianti_domains.bank.variations import (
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
from jianti_domains.storage_keys import bucket_for, parse_key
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
            bucket = bucket_for(parse_key(key), tenant_id=tenant_id)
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
    """命题模型可选的标签（旧 ``getTagCatalog``）：情境预置标签 + 本租户 ``tag_catalog`` 里同学科

    同学段的自定义标签。学段 = ``stage_from_grade(文档年级)``；自定义目录按码点排序（旧 ``ORDER BY
    name`` 是 SQLite 二进制序，R12）；学科为空时自定义目录取不到（旧 ``subject = NULL`` 不匹配任何
    行），预置标签按数学（旧实现未知学科回落数学）。
    """
    stage = stage_from_grade(grade)
    custom: list[str] = []
    if subject:
        custom = sorted(
            (
                await session.execute(
                    select(TagCatalog.name).where(
                        TagCatalog.tenant_id == tenant_id,
                        TagCatalog.subject == subject,
                        TagCatalog.stage == stage,
                    )
                )
            ).scalars()
        )
    profile = await load_teacher_profile(session, tenant_id=tenant_id)
    return allowed_variation_tags(subject or "数学", stage, profile, custom)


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

    async def fail(self, *, message: str, code: str) -> None:
        """失败收尾（调用方已回滚）：同样只写还在跑的运行——已被扫成 ``failed`` 的，保留扫描写下的原因。"""
        await self._session.execute(
            self._update_active(
                status=VariationRunStatus.FAILED,
                error=message[:_MAX_ERROR_LENGTH],
                completed_at=now(),
                result_json={**self._data, "error_code": code},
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
        else await load_variation_source(session, tenant_id=ctx.tenant_id, question_id=card_id)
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
        current = await load_variation_source(session, tenant_id=ctx.tenant_id, question_id=source_id)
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
        await writer.fail(message=message, code=code)
        await session.commit()
        raise
    # 全部写入都是不同步 identity map 的 ``UPDATE``——重读一次，回执与库里一致。
    await session.refresh(run)
    return run, False


__all__ = [
    "CANDIDATE_STATUSES",
    "MAX_SOURCE_IMAGES",
    "MAX_SOURCE_IMAGE_BYTES",
    "STALE_RUN_ERROR",
    "STALE_RUN_ERROR_CODE",
    "StartVariationRequest",
    "allowed_tags_for",
    "get_variation_run",
    "get_variation_run_by_key",
    "load_source_images",
    "source_ineligibility",
    "start_variation_run",
    "sweep_stale_runs",
]
