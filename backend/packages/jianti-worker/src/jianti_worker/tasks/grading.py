"""``grade_submission``——批改 worker（``grading-worker``）的 arq 任务，
一次批改运行的装配根。docs/plan/13 R6/R7/R20，
Task 6c。

骨架照 ``tasks/extraction.py``（那里的长注释解释了每一步为什么这样排，这里不重复）：进程内准入检查 → 短事务
**自己领取**租约 → 登记 ``ctx["active"]`` → ``LeaseHeartbeat(renew=…)`` 包住 ``run_grading`` → 终态。
排序 / 容量 / 重新派发是 ``tasks/grading_dispatch.grading_dispatch_tick`` 的事，这里不做。

## 与识题不同的三处

1. **逐题落库**（R7）：``run_grading`` 每批完一题就经 ``SqlGradingRepository.persist_item`` 提交一次，
   收尾（``finalize``：运行 complete、提交 ai_graded、重算总分）也由 ``run_grading`` 自己调——
   这里**不再**调一次。
   进程在两题之间被杀：已落的题留着，租约过期后回收、重试时 ``load_items`` 只返回还没出结果的题。
2. **失败落点是 ``record_grading_failure``**（R20）：可重试且没到 ``GRADING_MAX_ATTEMPTS`` → ``retry_wait``；
   否则 → ``failed``、提交转 ai_graded。``failed`` 时**同一个事务里**再调 ``recompute_submission``——
   ``record_grading_failure`` 只转状态，
   不重算总分与复核态。加锁顺序「运行 → 提交 → tenant_settings」由它保证，
   ``recompute_submission`` 只再碰已经锁住的那份提交。``max_attempts`` 一律传 ``GRADING_MAX_ATTEMPTS``（5），
   不用识题的 8。
3. **选模型看本批有没有图**：``requires_vision`` = 本批待批的题里有任何一张图（学生照片或题图）。
   没有待批的题（上一次已全部落库、只差收尾就被中断）时不解析模型——直接收尾，免得租户此刻没配模型也把一份
   已经批完的提交判失败。

## ``ctx["active"]`` 所有权

与识题同一条规则（``jianti_worker/lifecycle.py`` 模块 docstring）：
只有 ``asyncio.CancelledError`` 时保留条目，
交给 ``on_shutdown`` 经 ``ActiveLease.release``（``release_grading_lease``：running → queued、
attempt - 1）释放；
其余每一条退出路径都在 ``finally`` 里 pop。
"""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime
from typing import Any
from uuid import UUID

from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.session import session_scope
from jianti_adapters.models.factory import get_model_gateway
from jianti_adapters.models.metered import MeteredModel
from jianti_adapters.models.registry import resolve_profile
from jianti_adapters.models.repository import ScopedQuotaRepository, ScopedUsageRepository
from jianti_adapters.platform.tenant_guard import grading_run_tenant_is_serving
from jianti_adapters.queue.grading_lease import (
    ClaimedGradingRun,
    claim_grading_run,
    release_grading_lease,
    renew_grading_lease,
)
from jianti_adapters.queue.grading_maintenance import record_grading_failure
from jianti_adapters.storage.factory import get_storage
from jianti_adapters.teaching.grading_repository import SqlGradingRepository
from jianti_adapters.teaching.submission_service import recompute_submission
from jianti_core.config import settings as app_settings
from jianti_core.errors import JiantiError, LeaseLostError, WorkerInternalError
from jianti_core.logging import tenant_id_var
from jianti_core.time import now
from jianti_core.types import Role, TenantContext
from jianti_domains.enums import ExtractionRunStatus
from jianti_domains.model_calls import ResolvedModelProfile
from jianti_domains.ports import ModelPort
from jianti_domains.teaching.grading import GRADING_MAX_ATTEMPTS, run_grading
from jianti_worker.heartbeat import LeaseHeartbeat
from jianti_worker.lifecycle import ActiveLease

logger = logging.getLogger("jianti.worker")


async def grade_submission(ctx: dict[str, Any], run_id: str) -> str:
    """返回值只用于本地调试（``keep_result=0``）：``"deferred"`` / ``"not_claimable"`` / ``"lease_lost"`` /
    运行的新状态（``"complete"`` / ``"retry_wait"`` / ``"failed"``）。"""
    if ctx.get("shutting_down") or ctx["running"] >= app_settings.grading_worker_max_jobs:
        return "deferred"
    ctx["running"] += 1
    try:
        return await _grade_submission(ctx, UUID(run_id))
    finally:
        ctx["running"] -= 1


async def _grade_submission(ctx: dict[str, Any], run_id: UUID) -> str:
    worker_id: str = ctx["worker_id"]

    # 阶段 14 B1：租户被停用/软删除 → 不领租约、不调模型（运行行留着，启用/恢复后照常调度）。
    async with session_scope() as session:
        if not await grading_run_tenant_is_serving(session, run_id):
            logger.info("租户已停用，批改任务短路：run_id=%s", run_id)
            return "tenant_disabled"

    async with session_scope() as session:
        claimed = await claim_grading_run(session, run_id=run_id, worker_id=worker_id, now=now())
    if claimed is None:
        logger.debug("领不到批改租约，干净返回：run_id=%s", run_id)
        return "not_claimable"

    tenant_id_var.set(str(claimed.tenant_id))

    async def _release(session: AsyncSession, at: datetime) -> bool:
        return await release_grading_lease(session, run_id=run_id, worker_id=worker_id, now=at)

    active: dict[UUID, ActiveLease] = ctx["active"]
    active[run_id] = ActiveLease(tenant_id=claimed.tenant_id, release=_release)

    keep_active = False
    try:
        return await _run_claimed(worker_id=worker_id, claimed=claimed)
    except asyncio.CancelledError:
        keep_active = True
        raise
    except LeaseLostError:
        return "lease_lost"
    finally:
        if not keep_active:
            active.pop(run_id, None)


async def _run_claimed(*, worker_id: str, claimed: ClaimedGradingRun) -> str:
    run_id = claimed.run_id
    repo = SqlGradingRepository(session_scope, get_storage(), run_id=run_id, worker_id=worker_id)

    async def _renew(session: AsyncSession, at: datetime) -> bool:
        return await renew_grading_lease(session, run_id=run_id, worker_id=worker_id, now=at)

    host_task = asyncio.current_task()
    if host_task is None:  # pragma: no cover - arq 任务恒运行在一个 Task 里
        raise RuntimeError("grade_submission 必须运行在一个 asyncio.Task 里")

    try:
        async with LeaseHeartbeat(
            renew=_renew,
            interval_seconds=app_settings.grading_heartbeat_seconds,
            host_task=host_task,
            label=f"grading run_id={run_id} worker_id={worker_id}",
        ):
            items = await repo.load_items(run_id)
            if not items:
                await repo.finalize(run_id)
                return ExtractionRunStatus.COMPLETE.value
            model, profile = await _build_model(
                tenant_id=claimed.tenant_id,
                requested_profile_id=claimed.model_profile_id,
                user_id=repo.assigned_by,
                requires_vision=any(item.student_images or item.question_images for item in items),
            )
            graded = await run_grading(repo=repo, model=model, profile=profile, run_id=run_id)
            logger.info("批改完成：run_id=%s attempt=%s graded=%d", run_id, claimed.attempt, graded)
            return ExtractionRunStatus.COMPLETE.value
    except LeaseLostError:
        raise
    except JiantiError as exc:
        return await _report_failure(exc, claimed=claimed, worker_id=worker_id)
    except Exception as exc:
        # 同 extraction.py：没被包装成 JiantiError 的异常（代码 bug、裸驱动错误）也要记账——
        # 否则运行卡在 running
        # 直到租约过期，被回收器写成「进程中断」，把真实错因藏起来。原始栈只进服务端日志。
        logger.exception(
            "批改任务因未预期的异常中止：run_id=%s tenant_id=%s attempt=%s",
            run_id,
            claimed.tenant_id,
            claimed.attempt,
        )
        wrapped = WorkerInternalError(f"批改任务内部错误：{type(exc).__name__}: {exc}")
        return await _report_failure(wrapped, claimed=claimed, worker_id=worker_id)


async def _report_failure(exc: JiantiError, *, claimed: ClaimedGradingRun, worker_id: str) -> str:
    """一次尝试失败：退避 / 判失败 / 熔断（``record_grading_failure``），判失败时同一事务里重算提交（R20）。

    租约已不归自己 → ``record_grading_failure`` 抛 ``LeaseLostError``，原样上抛、什么都不写。
    """
    moment = now()
    async with session_scope() as session:
        status = await record_grading_failure(
            session,
            run_id=claimed.run_id,
            worker_id=worker_id,
            error=exc,
            now=moment,
            max_attempts=GRADING_MAX_ATTEMPTS,
        )
        if status is ExtractionRunStatus.FAILED:
            await recompute_submission(session, submission_id=claimed.submission_id, now=moment)
    logger.warning(
        "批改尝试失败：run_id=%s attempt=%s code=%s → %s",
        claimed.run_id,
        claimed.attempt,
        exc.code,
        status.value,
    )
    return status.value


async def _build_model(
    *, tenant_id: UUID, requested_profile_id: UUID | None, user_id: UUID | None, requires_vision: bool
) -> tuple[ModelPort, ResolvedModelProfile]:
    """照 ``tasks/extraction.py::_build_model``：短 session 解析模型配置；``MeteredModel`` 每次调用前查配额、
    调用后记 ``usage_records``（``purpose = submission_grading``，R24）。

    ``TenantContext.user_id`` 取布置作业的教师（``assignments.created_by``，可空）——worker 没有登录用户，
    用量归到「这份作业是谁布置的」最贴近「谁发起了这次批改」。
    """
    async with session_scope() as session:
        # 老师只配了个人模型（自带 Key）时，用布置作业的老师自己的配置兜底（见 resolve_profile）。
        profile = await resolve_profile(
            session,
            tenant_id=tenant_id,
            requested_id=requested_profile_id,
            requires_vision=requires_vision,
            personal_fallback_owner_id=user_id,
        )
    ctx = TenantContext(tenant_id=tenant_id, role=Role.TEACHER, user_id=user_id)
    metered = MeteredModel(
        get_model_gateway(),
        quota=ScopedQuotaRepository(),
        sink=ScopedUsageRepository(tenant_id),
        ctx=ctx,
    )
    return metered, profile


__all__ = ["grade_submission"]
