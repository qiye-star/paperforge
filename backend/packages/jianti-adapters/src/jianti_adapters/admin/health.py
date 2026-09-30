"""平台健康聚合的各项检查（阶段 14 B5，docs/rebuild/14 §2.5）。

每项检查是一个独立协程，``run_check`` 给它套上独立超时与异常兜底：单项失败/超时只让这一项
变 ``down``，绝不拖垮整份响应。**输出里不放任何连接串、主机名或异常原文**——失败原因只写固定
的中文短语，真正的异常走日志（``logger.warning``，带堆栈）。

Redis 与存储都以端口注入（``HealthRedis`` 协议、``StoragePort``），api 测试用假对象顶替。
"""

from __future__ import annotations

import asyncio
import logging
import shutil
import tempfile
import time as _time
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Any, Final, Protocol

from sqlalchemy import func, or_, select, text

from jianti_adapters.db.enums import DocumentJobStatus, ExtractionRunStatus, ModelProfileScope
from jianti_adapters.db.models.billing import ModelProfile, TenantSettings
from jianti_adapters.db.models.ingestion import DocumentJob, ExtractionRun
from jianti_adapters.db.models.teaching import GradingRun
from jianti_adapters.db.session import session_scope
from jianti_core.time import now
from jianti_domains.ports import StoragePort
from jianti_domains.storage_keys import Bucket

logger = logging.getLogger(__name__)

#: 每项检查的独立超时（秒）。测试可 monkeypatch。
CHECK_TIMEOUT_SECONDS: Final = 3.0
#: arq 按 ``{queue_name}:health-check`` 写心跳键（``health_check_interval`` 秒续一次，键带短 TTL）。
EXTRACTION_HEARTBEAT_KEY: Final = "jianti:extract:health-check"
GRADING_HEARTBEAT_KEY: Final = "jianti:grade:health-check"
MODEL_TEST_STALE_AFTER: Final = timedelta(days=7)
FAILED_JOBS_WINDOW: Final = timedelta(hours=24)
FAILED_JOBS_DEGRADED_THRESHOLD: Final = 5
DISK_DEGRADED_FREE_PERCENT: Final = 15.0
DISK_DOWN_FREE_PERCENT: Final = 5.0
_PROBE_KEY: Final = "__health_probe__"

Metric = int | float | bool | str | None


class HealthRedis(Protocol):
    async def ping(self) -> Any: ...
    async def get(self, name: str) -> Any: ...


@dataclass(frozen=True, slots=True)
class CheckResult:
    status: str  # ok | degraded | down
    detail: str | None = None
    latency_ms: int | None = None
    metrics: Mapping[str, Metric] = field(default_factory=dict)
    items: tuple[Mapping[str, Any], ...] = ()


def _elapsed_ms(started: float) -> int:
    return int((_time.perf_counter() - started) * 1000)


async def run_check(name: str, check: Callable[[], Awaitable[CheckResult]]) -> CheckResult:
    """独立超时 + 异常兜底。``detail`` 只用固定短语，不带异常文本。"""
    started = _time.perf_counter()
    try:
        result = await asyncio.wait_for(check(), timeout=CHECK_TIMEOUT_SECONDS)
    except TimeoutError:
        logger.warning("health check %s timed out", name)
        return CheckResult("down", "检查超时", _elapsed_ms(started))
    except Exception:
        logger.warning("health check %s failed", name, exc_info=True)
        return CheckResult("down", "检查失败", _elapsed_ms(started))
    if result.latency_ms is None:
        return CheckResult(result.status, result.detail, _elapsed_ms(started), result.metrics, result.items)
    return result


async def check_database() -> CheckResult:
    async with session_scope() as session:
        await session.execute(text("SELECT 1"))
    return CheckResult("ok")


async def check_redis(redis: HealthRedis) -> CheckResult:
    await redis.ping()
    return CheckResult("ok")


async def check_storage(storage: StoragePort) -> CheckResult:
    ok = 0
    for bucket in Bucket:
        await storage.stat(_PROBE_KEY, bucket=bucket)  # 桶不存在/不可达会抛，对象不存在返回 None
        ok += 1
    return CheckResult("ok", metrics={"buckets": ok})


def _age_seconds(oldest: datetime | None, current: datetime) -> int | None:
    if oldest is None:
        return None
    if oldest.tzinfo is None:
        oldest = oldest.replace(tzinfo=current.tzinfo)
    return max(0, int((current - oldest).total_seconds()))


async def _heartbeat_alive(redis: HealthRedis, key: str) -> bool | None:
    try:
        return (await redis.get(key)) is not None
    except Exception:
        logger.warning("worker heartbeat read failed", exc_info=True)
        return None


async def check_queue(redis: HealthRedis) -> CheckResult:
    current = now()
    async with session_scope() as session:
        pending_jobs = (DocumentJobStatus.QUEUED, DocumentJobStatus.RETRY_WAIT)
        ex_pending, ex_oldest = (
            await session.execute(
                select(func.count(), func.min(DocumentJob.queued_at)).where(
                    DocumentJob.status.in_(pending_jobs)
                )
            )
        ).one()
        ex_running = await session.scalar(
            select(func.count()).where(DocumentJob.status == DocumentJobStatus.PROCESSING)
        )
        ex_stale = await session.scalar(
            select(func.count()).where(
                DocumentJob.status == DocumentJobStatus.PROCESSING, DocumentJob.lease_expires_at < current
            )
        )
        pending_runs = (ExtractionRunStatus.QUEUED, ExtractionRunStatus.RETRY_WAIT)
        gr_pending, gr_oldest = (
            await session.execute(
                select(func.count(), func.min(GradingRun.queued_at)).where(
                    GradingRun.status.in_(pending_runs)
                )
            )
        ).one()
        gr_running = await session.scalar(
            select(func.count()).where(GradingRun.status == ExtractionRunStatus.RUNNING)
        )
        gr_stale = await session.scalar(
            select(func.count()).where(
                GradingRun.status == ExtractionRunStatus.RUNNING, GradingRun.lease_expires_at < current
            )
        )
        paused = await session.scalar(
            select(func.count()).where(
                or_(TenantSettings.extraction_paused.is_(True), TenantSettings.grading_paused.is_(True))
            )
        )
    ex_alive = await _heartbeat_alive(redis, EXTRACTION_HEARTBEAT_KEY)
    gr_alive = await _heartbeat_alive(redis, GRADING_HEARTBEAT_KEY)
    metrics: dict[str, Metric] = {
        "extractionPending": int(ex_pending),
        "extractionRunning": int(ex_running or 0),
        "extractionStaleLeases": int(ex_stale or 0),
        "extractionOldestPendingAgeSeconds": _age_seconds(ex_oldest, current),
        "extractionWorkerAlive": ex_alive,
        "gradingPending": int(gr_pending),
        "gradingRunning": int(gr_running or 0),
        "gradingStaleLeases": int(gr_stale or 0),
        "gradingOldestPendingAgeSeconds": _age_seconds(gr_oldest, current),
        "gradingWorkerAlive": gr_alive,
        "circuitPausedTenants": int(paused or 0),
    }
    detail: str | None = None
    status = "ok"
    ex_busy = bool(ex_pending or ex_running)
    gr_busy = bool(gr_pending or gr_running)
    if (ex_alive is False and ex_busy) or (gr_alive is False and gr_busy):
        status, detail = "down", "有待处理任务但工作进程无心跳"
    elif ex_alive is not True or gr_alive is not True:
        status, detail = "degraded", "工作进程心跳未知或无心跳"
    elif ex_stale or gr_stale or paused:
        status, detail = "degraded", "存在过期租约或被熔断暂停的空间"
    return CheckResult(status, detail, metrics=metrics)


async def check_failed_jobs() -> CheckResult:
    since = now() - FAILED_JOBS_WINDOW
    async with session_scope() as session:
        extraction = int(
            await session.scalar(
                select(func.count()).where(
                    ExtractionRun.status == ExtractionRunStatus.FAILED, ExtractionRun.finished_at >= since
                )
            )
            or 0
        )
        grading = int(
            await session.scalar(
                select(func.count()).where(
                    GradingRun.status == ExtractionRunStatus.FAILED, GradingRun.finished_at >= since
                )
            )
            or 0
        )
    metrics: dict[str, Metric] = {
        "extractionFailed24h": extraction,
        "gradingFailed24h": grading,
        "windowHours": 24,
    }
    if extraction + grading >= FAILED_JOBS_DEGRADED_THRESHOLD:
        return CheckResult("degraded", "近 24 小时失败任务偏多", metrics=metrics)
    return CheckResult("ok", metrics=metrics)


async def check_disk() -> CheckResult:
    usage = await asyncio.to_thread(shutil.disk_usage, tempfile.gettempdir())
    free_percent = round(usage.free / usage.total * 100, 1) if usage.total else 0.0
    metrics: dict[str, Metric] = {
        "freeBytes": int(usage.free),
        "totalBytes": int(usage.total),
        "freePercent": free_percent,
    }
    if free_percent < DISK_DOWN_FREE_PERCENT:
        return CheckResult("down", "磁盘空间严重不足", metrics=metrics)
    if free_percent < DISK_DEGRADED_FREE_PERCENT:
        return CheckResult("degraded", "磁盘空间偏低", metrics=metrics)
    return CheckResult("ok", metrics=metrics)


async def check_models() -> CheckResult:
    current = now()
    async with session_scope() as session:
        rows = (
            await session.scalars(
                select(ModelProfile)
                .where(ModelProfile.scope == ModelProfileScope.PLATFORM, ModelProfile.enabled.is_(True))
                .order_by(ModelProfile.display_name)
            )
        ).all()
    items: list[dict[str, Any]] = []
    bad = 0
    for row in rows:
        tested_at = row.last_tested_at
        if tested_at is not None and tested_at.tzinfo is None:
            tested_at = tested_at.replace(tzinfo=current.tzinfo)
        stale = tested_at is None or current - tested_at > MODEL_TEST_STALE_AFTER
        failed = row.last_test_status is not None and row.last_test_status.value == "failed"
        if stale or failed:
            bad += 1
        items.append(
            {
                "id": row.id,
                "displayName": row.display_name,
                "model": row.model,
                "lastTestStatus": row.last_test_status.value if row.last_test_status else None,
                "lastTestedAt": tested_at,
                "stale": stale,
            }
        )
    metrics: dict[str, Metric] = {"enabledPlatformProfiles": len(rows), "needsAttention": bad}
    if bad:
        return CheckResult(
            "degraded", "有模型未测试、测试过期或最近一次测试失败", metrics=metrics, items=tuple(items)
        )
    return CheckResult("ok", metrics=metrics, items=tuple(items))
