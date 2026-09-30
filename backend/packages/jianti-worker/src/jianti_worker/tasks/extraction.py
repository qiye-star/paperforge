"""``extract_document``——arq 任务,整个识题管道的装配根。docs/rebuild/08，stage 08 T14。

「调度形态：信号 / 准入 / 领取,三件事永不合并」表格的最后一行：进程内准入检查 →
**自己领取租约** → 心跳 → 跑 → 终态。绝不做排序/公平性决策（那是
`jianti_worker.tasks.dispatch.dispatch_tick` 的职责),也绝不通过 HTTP 调用本系统
自己的 API——见 `jianti_worker/CLAUDE.md`「最重要的一条规则」。

## worker 绝不能通过 HTTP 调用本系统自己的 API

这是整个 08 阶段存在的理由。旧系统 `lib/extraction-queue.ts:496-508`
``await import("../app/api/extract/route")`` 直接调用路由处理器、伪造一个
`oai-authenticated-user-id` 请求头,把 HTTP 层当内部函数调用的 ABI 用——`extract_document`
是这个问题的修复本体：它是 `jianti_adapters.models.*`（`HttpModelGateway`/
`MeteredModel`/`registry.resolve_profile`）与 `jianti_domains.ingestion.service` 三个
纯服务函数（`assemble_extraction_request`/`run_extraction_stream`/`reconcile_document`）
唯一相遇的地方,全部是**进程内函数调用**,不出现任何指向本系统自身端口的
`httpx`/`aiohttp`/`requests`/URL 字面量。

## 为什么租约由 `extract_document` 自己领,不是 `dispatch_tick` 批量领

`dispatch_tick` 的 `select_dispatchable` 是一个只读、零锁的容量快照——它不知道全集群
还有多少 arq 槽位。一个 `extraction_concurrency=20` 的租户遇上 `max_jobs=6` 的单
worker,如果调度器批量领取租约,会被盖 20 个租约,其中 14 个在 Redis 队列里干等 90 秒、
过期、被回收,`attempt` 一路涨到 8 却一次模型都没调过——教师的任务在约 12 分钟后失败,
而它从未联系过模型。所以：公平性/排序/容量由 `dispatch_tick` 的只读查询决定（任何副本
都能并发跑),租约在执行者（本文件）自己的事务里、真正开工前几毫秒才拿。

## ``ctx["active"]`` 所有权

见 `jianti_worker/lifecycle.py` 模块 docstring——`asyncio.CancelledError` 时留给
`on_shutdown`，**其余每一条退出路径**（干净终态、租约丢失、任何逃出 `_run_claimed`
的异常）都由 `_extract_document` 自己在 `finally` 里 pop。
"""

from __future__ import annotations

import asyncio
import logging
import secrets
from typing import Any
from uuid import UUID

from jianti_adapters.db.session import session_scope
from jianti_adapters.ingestion.classification_repository import SqlClassificationRepository
from jianti_adapters.ingestion.cropper import PillowCropper
from jianti_adapters.ingestion.repository import SqlExtractionRepository
from jianti_adapters.models.factory import get_model_gateway
from jianti_adapters.models.metered import MeteredModel
from jianti_adapters.models.registry import resolve_profile
from jianti_adapters.models.repository import ScopedQuotaRepository, ScopedUsageRepository
from jianti_adapters.platform.tenant_guard import document_tenant_is_serving
from jianti_adapters.queue.circuit import record_extraction_failure
from jianti_adapters.queue.lease import ClaimedJob, claim_job
from jianti_adapters.storage.factory import get_storage
from jianti_core.config import settings as app_settings
from jianti_core.errors import JiantiError, LeaseLostError, WorkerInternalError
from jianti_core.logging import tenant_id_var
from jianti_core.time import now
from jianti_core.types import Role, TenantContext
from jianti_domains.ingestion.classification import classify_document
from jianti_domains.ingestion.service import (
    ExtractionFailure,
    ExtractionState,
    IdempotentReplay,
    ReconcileResult,
    assemble_extraction_request,
    reconcile_document,
    run_extraction_stream,
)
from jianti_domains.model_calls import ResolvedModelProfile
from jianti_domains.ports import ModelPort, StoragePort
from jianti_worker.heartbeat import LeaseHeartbeat
from jianti_worker.lifecycle import ActiveLease

logger = logging.getLogger("jianti.worker")


async def extract_document(ctx: dict[str, Any], document_id: str) -> str:
    """返回值只用于本地调试（arq 侧 ``keep_result=0``,不会真的存下来）：

    ``"deferred"``（进程内已满员/正在关闭,连租约都没尝试领取）、``"not_claimable"``
    （领不到,零变更干净返回）、``"lease_lost"``、或者 `reconcile_document` 算出的真实
    终态字符串（``"complete"``/``"retry_wait"``/``"failed"``）。
    """
    # 第 1 步：非阻塞准入检查,必须在任何 DB 访问之前——零 DB 往返,超发的信号立刻返回,
    # 不占住一个进程内并发槽位（这是 max_jobs = extraction_worker_max_jobs + 2 里那
    # "+2" 留给 dispatch_tick 的槽位之外，真正的并发上限）。
    if ctx.get("shutting_down") or ctx["running"] >= app_settings.extraction_worker_max_jobs:
        return "deferred"

    # 第 2 步：进程内并发计数器，包住整个函数体——与 claim_job 的租户级 DB 容量闸门是
    # 两道独立的闸门，不是同一件事的两种写法。
    ctx["running"] += 1
    try:
        return await _extract_document(ctx, document_id)
    finally:
        ctx["running"] -= 1


async def _extract_document(ctx: dict[str, Any], document_id: str) -> str:
    worker_id: str = ctx["worker_id"]
    doc_id = UUID(document_id)

    # 第 2.5 步（阶段 14 B1）：租户被停用/软删除 → 不领租约、不调模型，任务行留在队列里
    # （启用/恢复后照常调度）。已在途的模型调用不受影响。
    async with session_scope() as session:
        if not await document_tenant_is_serving(session, doc_id):
            logger.info("租户已停用，识题任务短路：document_id=%s", doc_id)
            return "tenant_disabled"

    # 第 3 步：自己领取租约——一个独立的短事务，claim_job 内部第一条语句是按租户的
    # 咨询锁（见 jianti_adapters.queue.lease 模块 docstring）。
    async with session_scope() as session:
        claimed = await claim_job(session, doc_id, worker_id=worker_id, now=now())
    if claimed is None:
        logger.debug("领不到租约，干净返回：document_id=%s", doc_id)
        return "not_claimable"

    tenant_id_var.set(str(claimed.tenant_id))

    # 第 4 步：登记进 ctx["active"]——on_shutdown 兜底释放的依据。
    active: dict[UUID, ActiveLease] = ctx["active"]
    active[claimed.document_id] = ActiveLease(document_id=claimed.document_id, tenant_id=claimed.tenant_id)

    repo = SqlExtractionRepository(
        tenant_id=claimed.tenant_id,
        document_id=claimed.document_id,
        lease_owner=worker_id,
        progress=ctx["progress"],
    )

    # ctx["active"] 的所有权规则只有一条例外：asyncio.CancelledError 时**保留**条目，
    # 交给 on_shutdown 释放（见 jianti_worker/lifecycle.py 模块 docstring「这条注释请勿
    # 删除」一节）。除此之外的每一条退出路径——干净终态、租约丢失、以及任何逃出
    # _run_claimed 的异常——都必须 pop。
    #
    # 终审复核 Important 2：这里原来是 `except LeaseLostError: pop` + `else: pop`，
    # 没有 finally。于是任何第三种异常（_run_claimed 兜底之后仍然可能有的、比如
    # _report_failure 自己失败）会直接带着 active 里的条目逃出去，在一个长跑的 worker
    # 进程里无界增长。用一个显式的 keep_active 标志 + finally 把"除 CancelledError 外
    # 一律 pop"这条规则写成单一、穷尽的表达，不再依赖"把每一种异常都列全"。
    keep_active = False
    try:
        outcome = await _run_claimed(worker_id=worker_id, claimed=claimed, repo=repo)
    except asyncio.CancelledError:
        keep_active = True
        raise
    except LeaseLostError:
        # 租约已经不属于我们了——不再写任何东西（见 _run_claimed 里同名 except 分支
        # 的注释），本地记账清掉即可，数据库那边的真相早已经是别的 worker 的了。
        return "lease_lost"
    else:
        return outcome
    finally:
        if not keep_active:
            active.pop(claimed.document_id, None)


async def _run_claimed(*, worker_id: str, claimed: ClaimedJob, repo: SqlExtractionRepository) -> str:
    storage = get_storage()
    state: ExtractionState | None = None

    try:
        # ExtractionContext.created_by 是 TenantContext.user_id 的唯一来源（worker 没有
        # 登录用户）——load_context() 会在下面 assemble_extraction_request() 内部再被
        # 调用一次（它自己内部第一条语句就是它），这里重复的一次只读查询换来的是不需要
        # 在这一层重新手写一遍等价的 SQL/ORM 查询，用同一个已经测过的 Port 方法。
        document_context = await repo.load_context()
        model, profile = await _build_model(
            tenant_id=claimed.tenant_id,
            requested_profile_id=claimed.profile_id,
            created_by=document_context.created_by,
        )
        cropper = PillowCropper()

        host_task = asyncio.current_task()
        if host_task is None:  # pragma: no cover - arq 任务恒运行在一个 Task 里
            raise RuntimeError("extract_document 必须运行在一个 asyncio.Task 里")

        async with LeaseHeartbeat(document_id=claimed.document_id, worker_id=worker_id, host_task=host_task):
            plan = await assemble_extraction_request(
                repo=repo,
                storage=storage,
                profile=profile,
                verify_protocol_enabled=app_settings.extraction_verify_protocol_enabled,
            )
            if isinstance(plan, IdempotentReplay):
                result = await reconcile_document(repo=repo, storage=storage)
                return str(result.decision.job_status.value)

            state = plan.state
            state = await run_extraction_stream(
                plan, model=model, repo=repo, storage=storage, cropper=cropper
            )
            if app_settings.extraction_classification_enabled and state.received_done:
                await _classify(claimed=claimed, worker_id=worker_id, repo=repo, model=model, profile=profile)
            result = await reconcile_document(repo=repo, storage=storage, state=state)
            return str(result.decision.job_status.value)
    except LeaseLostError:
        # 租约已经丢失：不再调用 reconcile_document——任何进一步的写入都会在
        # repo.finalize() 的第一条语句（assert_lease）再次抛出同一个异常，交给调用方
        # 干净处理，这里不吞、不包装。
        raise
    except JiantiError as exc:
        result = await _report_failure(exc, state=state, claimed=claimed, repo=repo, storage=storage)
        return str(result.decision.job_status.value)
    except Exception as exc:
        # 终审复核 Important 2：没有这一支的时候，任何一个**没有被包装成 JiantiError**
        # 的异常会整个逃出 extract_document——这次失败于是完全没有被记账：不走
        # _report_failure（熔断计数不涨、document_jobs 不落真实错因），任务卡在
        # processing 直到 90 秒租约自然过期，最后由 reap_job_leases 写下一句
        # "工作进程中断，等待自动恢复"，把一个真实的代码 bug 伪装成一次进程中断，下一次
        # 重试还要再付一整次模型调用的钱才能撞上同一个崩溃。已确认可达的两条路径：
        # PillowCropper.crop 没有把 PIL.UnidentifiedImageError / 其它 OSError 包成
        # JiantiError；流跑到一半撞上一个裸 asyncpg.OperationalError 同理。
        #
        # 真实的 traceback 必须留在服务端日志里（logger.exception）——这正是运营需要
        # 原始 Python 栈而不是一句通用文案的场合；教师可见的 document_jobs.last_error
        # 只拿到异常类型与文案（见 WorkerInternalError 的 docstring）。
        logger.exception(
            "识题任务因未预期的异常中止：document_id=%s tenant_id=%s attempt=%s",
            claimed.document_id,
            claimed.tenant_id,
            claimed.attempt,
        )
        wrapped = WorkerInternalError(f"识题任务内部错误：{type(exc).__name__}: {exc}")
        result = await _report_failure(wrapped, state=state, claimed=claimed, repo=repo, storage=storage)
        return str(result.decision.job_status.value)


async def _classify(
    *,
    claimed: ClaimedJob,
    worker_id: str,
    repo: SqlExtractionRepository,
    model: ModelPort,
    profile: ResolvedModelProfile,
) -> None:
    """docs/rebuild/10d §四：识题流跑完（收到 ``done``）之后、终态对账之前，判节学科 + 打标签。

    放在对账**之前**：还在租约与心跳之内，写入受同一条租约纪律保护；终态 ``done`` 事件发出时
    标签已经落库，审核台那一次重取就能看到，不需要第二个事件。**失败绝不影响识题结果**——
    除了租约丢失（原样上抛，交给外层同一套处理）与取消，任何异常只记日志。
    """
    try:
        await repo.write_progress(phase="classifying", message="正在识别学科与知识点标签")
        outcome = await classify_document(
            repo=SqlClassificationRepository(
                tenant_id=claimed.tenant_id, document_id=claimed.document_id, lease_owner=worker_id
            ),
            model=model,
            profile=profile,
            document_id=claimed.document_id,
        )
    except (LeaseLostError, asyncio.CancelledError):
        raise
    except Exception:
        logger.exception(
            "学科/标签分类失败（不影响识题结果）：document_id=%s tenant_id=%s",
            claimed.document_id,
            claimed.tenant_id,
        )
        return
    logger.info(
        "学科/标签分类完成：document_id=%s calls=%s applied=%s suggestions=%s dropped=%s",
        claimed.document_id,
        outcome.calls,
        len(outcome.applied),
        len(outcome.suggestions),
        outcome.dropped,
    )


async def _report_failure(
    exc: JiantiError,
    *,
    state: ExtractionState | None,
    claimed: ClaimedJob,
    repo: SqlExtractionRepository,
    storage: StoragePort,
) -> ReconcileResult:
    """识题失败的唯一落点：先记一次熔断计数,再把这次失败对账进 document_jobs/

    extraction_runs（``reconcile_document`` 内部按退避/熔断规则决定 ``retry_wait``
    还是 ``failed``）。
    """
    async with session_scope() as session:
        await record_extraction_failure(session, claimed.tenant_id, last_error=str(exc), now=now())

    failure = ExtractionFailure(
        code=exc.code,
        message=str(exc),
        retryable=exc.retryable,
        # ExtractionFailure.attempt 的 docstring 明确写着这里应该传 document_jobs 自己
        # 的 job_attempt（claim_job 领取时已经 +1 过的 claimed.attempt），"真正的有效
        # 尝试次数由 reconcile_document 结合 state.attempt（run_attempt，若有）用
        # effective_attempt() 一起算出来，调用方不需要自己算"——这里不重复调用
        # jianti_domains.ingestion.retry.effective_attempt 预先算一遍（两次应用是幂等
        # 的，不会得到不同结果，但没有理由不遵循 Port 自身写明的调用约定）。
        attempt=claimed.attempt,
        retry_after_seconds=exc.retry_after_seconds,
        rnd=secrets.randbelow(1_000_000) / 1_000_000,
    )
    return await reconcile_document(repo=repo, storage=storage, state=state, failure=failure)


async def _build_model(
    *, tenant_id: UUID, requested_profile_id: UUID | None, created_by: UUID | None
) -> tuple[ModelPort, ResolvedModelProfile]:
    """镜像 ``jianti_api/deps.py::model()`` 的装配根,两处刻意的差异见本模块顶部

    docstring 引用的 brief 原文：① profile 解析用一个**短** session（整卷流可能跑
    几分钟,不能像请求级 session 那样一直占着连接并留下 idle-in-transaction）；
    ② ``TenantContext.user_id`` 取 ``documents.created_by``（可空,worker 没有登录
    用户）。
    """
    async with session_scope() as session:
        profile = await resolve_profile(
            session, tenant_id=tenant_id, requested_id=requested_profile_id, requires_vision=True
        )

    ctx = TenantContext(tenant_id=tenant_id, role=Role.TEACHER, user_id=created_by)
    metered = MeteredModel(
        get_model_gateway(),
        quota=ScopedQuotaRepository(),
        sink=ScopedUsageRepository(tenant_id),
        ctx=ctx,
    )
    return metered, profile


__all__ = ["extract_document"]
