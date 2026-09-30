"""``jianti_adapters/queue/grading_maintenance.py``：批改运行的回收、提升、可分发选择、失败记录与租户熔断、
恢复；外加 ``pool.enqueue_grading_signal`` 落到真实 Redis 的形状。docs/plan/13 R5/R6/R20，Task 6a。

逐条镜像 08 的 ``test_dispatch.py``。最大尝试次数由调用方传入（控制者裁定：常量 ``GRADING_MAX_ATTEMPTS = 5``
在 ``jianti_domains.teaching.grading``，由 Task 6b 创建，这里不 import，测试直接传 5）。
熔断断言同时钉住「批改熔断绝不碰 ``extraction_*`` 列」与反方向「识题熔断绝不碰 ``grading_*`` 列」（R6）。
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
import pytest_asyncio
import redis.asyncio as redis_asyncio
from arq import create_pool
from arq.connections import RedisSettings
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.enums import ExtractionRunStatus
from jianti_adapters.db.models import GradingRun, TenantSettings
from jianti_adapters.queue.circuit import record_extraction_failure
from jianti_adapters.queue.grading_lease import assert_grading_lease
from jianti_adapters.queue.grading_maintenance import (
    GRADING_INTERRUPTED_MESSAGE,
    GRADING_MAX_ATTEMPTS_EXCEEDED_MESSAGE,
    ReapedGradingRun,
    promote_due_grading_runs,
    reap_grading_leases,
    record_grading_failure,
    reset_grading_failure_streak,
    resume_grading,
    select_dispatchable_grading_runs,
)
from jianti_adapters.queue.pool import (
    GRADING_QUEUE_NAME,
    GRADING_SIGNAL_EXPIRES_SECONDS,
    ArqTaskQueue,
    enqueue_grading_signal,
)
from jianti_core.config import settings
from jianti_core.errors import LeaseLostError, ModelTimeoutError, QuotaExceededError
from jianti_core.time import now
from jianti_domains.task_retry import BACKOFF_SECONDS
from tests.integration._grading_seed import delete_teaching_rows, grading_run

T0 = datetime(2026, 1, 1, 12, 0, tzinfo=UTC)
LEASE = timedelta(seconds=settings.grading_lease_seconds)
MAX_ATTEMPTS = 5  # = jianti_domains.teaching.grading.GRADING_MAX_ATTEMPTS（Task 6b）


async def _submission_status(db_session: AsyncSession, seeded) -> str:
    await db_session.refresh(seeded.submission)
    return str(seeded.submission.status)


# ── reap_grading_leases ──────────────────────────────────────────────


async def test_reap_expired_running_goes_to_retry_wait_with_backoff(db_session, seed) -> None:
    tenant = await seed.tenant(kind="school")
    seeded = await grading_run(
        db_session,
        tenant,
        status="running",
        lease_owner="w-dead",
        lease_expires_at=T0 - timedelta(seconds=1),
        attempt=2,
    )

    reaped = await reap_grading_leases(db_session, now=T0, max_attempts=MAX_ATTEMPTS)

    assert reaped == [
        ReapedGradingRun(
            run_id=seeded.run.id,
            tenant_id=tenant.id,
            submission_id=seeded.submission.id,
            status=ExtractionRunStatus.RETRY_WAIT,
        )
    ]
    run = seeded.run
    await db_session.refresh(run)
    assert run.status == "retry_wait"
    assert run.attempt == 2  # 回收只是承认这次没结果，不开始新的一次
    assert run.next_attempt_at == T0 + timedelta(seconds=BACKOFF_SECONDS[1])  # attempt 2 → 退避表第 2 档
    assert run.lease_owner is None
    assert run.lease_expires_at is None
    assert run.error == GRADING_INTERRUPTED_MESSAGE
    assert run.finished_at is None
    assert run.updated_at == T0
    assert await _submission_status(db_session, seeded) == "ai_grading"


async def test_reap_backoff_follows_the_table_per_attempt(db_session, seed) -> None:
    tenant = await seed.tenant(kind="school")
    runs = [
        await grading_run(
            db_session,
            tenant,
            status="running",
            lease_owner="w-dead",
            lease_expires_at=T0 - timedelta(seconds=1),
            attempt=attempt,
        )
        for attempt in (1, 3, 4)
    ]

    reaped = await reap_grading_leases(db_session, now=T0, max_attempts=MAX_ATTEMPTS)
    assert sorted(r.run_id for r in reaped) == sorted(s.run.id for s in runs)  # 按 run_id 排序返回
    assert [r.run_id for r in reaped] == sorted(r.run_id for r in reaped)
    assert {r.status for r in reaped} == {ExtractionRunStatus.RETRY_WAIT}

    for seeded, attempt in zip(runs, (1, 3, 4), strict=True):
        await db_session.refresh(seeded.run)
        assert seeded.run.next_attempt_at == T0 + timedelta(seconds=BACKOFF_SECONDS[attempt - 1])


async def test_reap_lease_expiring_exactly_now_is_reaped(db_session, seed) -> None:
    """``lease_expires_at == now`` 视为过期——与 ``assert``/``renew``/容量计数的 ``>`` 互补。"""
    tenant = await seed.tenant(kind="school")
    seeded = await grading_run(
        db_session, tenant, status="running", lease_owner="w-1", lease_expires_at=T0, attempt=1
    )

    reaped = await reap_grading_leases(db_session, now=T0, max_attempts=MAX_ATTEMPTS)
    assert [r.run_id for r in reaped] == [seeded.run.id]
    await db_session.refresh(seeded.run)
    assert seeded.run.status == "retry_wait"


async def test_reap_fifth_attempt_fails_run_and_moves_submission_to_ai_graded(db_session, seed) -> None:
    tenant = await seed.tenant(kind="school")
    seeded = await grading_run(
        db_session,
        tenant,
        status="running",
        lease_owner="w-dead",
        lease_expires_at=T0 - timedelta(seconds=1),
        attempt=MAX_ATTEMPTS,
    )

    reaped = await reap_grading_leases(db_session, now=T0, max_attempts=MAX_ATTEMPTS)

    # 6c 靠这份清单给变成 failed 的提交调 recompute_submission、清 grade:{run_id} 的残留 arq 键。
    assert reaped == [
        ReapedGradingRun(
            run_id=seeded.run.id,
            tenant_id=tenant.id,
            submission_id=seeded.submission.id,
            status=ExtractionRunStatus.FAILED,
        )
    ]
    run = seeded.run
    await db_session.refresh(run)
    assert run.status == "failed"
    assert run.next_attempt_at is None
    assert run.lease_owner is None
    assert run.error == GRADING_MAX_ATTEMPTS_EXCEEDED_MESSAGE
    assert run.finished_at == T0
    # R20：运行失败 → 提交转 ai_graded（未出结果的题等教师），不会永远卡在「批改中」。
    assert await _submission_status(db_session, seeded) == "ai_graded"


async def test_reap_failure_leaves_non_ai_grading_submission_alone(db_session, seed) -> None:
    """提交已被别的路径推进（比如教师在 ai_grading 期间打满分后收尾）——只有 ai_grading 才转。"""
    tenant = await seed.tenant(kind="school")
    seeded = await grading_run(
        db_session,
        tenant,
        submission_status="reviewed",
        status="running",
        lease_owner="w-dead",
        lease_expires_at=T0 - timedelta(seconds=1),
        attempt=MAX_ATTEMPTS,
    )

    await reap_grading_leases(db_session, now=T0, max_attempts=MAX_ATTEMPTS)

    assert await _submission_status(db_session, seeded) == "reviewed"


async def test_reap_ignores_live_leases_and_other_states(db_session, seed) -> None:
    tenant = await seed.tenant(kind="school")
    live = await grading_run(
        db_session,
        tenant,
        status="running",
        lease_owner="w-1",
        lease_expires_at=T0 + timedelta(seconds=1),
        attempt=1,
    )
    queued = await grading_run(db_session, tenant)

    assert await reap_grading_leases(db_session, now=T0, max_attempts=MAX_ATTEMPTS) == []
    await db_session.refresh(live.run)
    await db_session.refresh(queued.run)
    assert live.run.status == "running"
    assert queued.run.status == "queued"


async def test_reaper_skips_a_row_locked_by_a_healthy_worker(committed_engine, committed_tenant) -> None:
    """回收器 ``SKIP LOCKED``：健康 worker 在 ``assert_grading_lease``（阻塞 ``FOR UPDATE``）里持着行锁时，
    回收器（用的是一个已经过了到期时刻的 now）直接跳过这行，不等、也不抢——两条独立连接。"""
    tenant = await committed_tenant.tenant(kind="school")
    try:
        start = now()
        async with AsyncSession(committed_engine, expire_on_commit=False) as session, session.begin():
            seeded = await grading_run(
                session,
                tenant,
                status="running",
                lease_owner="w-1",
                lease_expires_at=start + LEASE,
                attempt=1,
            )
        run_id = seeded.run.id

        async with AsyncSession(committed_engine) as worker_session, worker_session.begin():
            await assert_grading_lease(worker_session, run_id=run_id, worker_id="w-1", now=start)
            async with AsyncSession(committed_engine) as reaper_session, reaper_session.begin():
                reaped = await asyncio.wait_for(
                    reap_grading_leases(
                        reaper_session, now=start + LEASE + timedelta(seconds=1), max_attempts=MAX_ATTEMPTS
                    ),
                    timeout=5,
                )
            assert reaped == []

        async with AsyncSession(committed_engine) as session:
            status = await session.scalar(select(GradingRun.status).where(GradingRun.id == run_id))
        assert status == "running"
    finally:
        async with committed_engine.connect() as connection:
            await connection.execution_options(isolation_level="AUTOCOMMIT")
            await delete_teaching_rows(connection, [tenant.id])


# ── promote_due_grading_runs ─────────────────────────────────────────


async def test_promote_due_retry_wait_to_queued(db_session, seed) -> None:
    tenant = await seed.tenant(kind="school")
    due = await grading_run(db_session, tenant, status="retry_wait", attempt=2, next_attempt_at=T0)
    not_due = await grading_run(
        db_session, tenant, status="retry_wait", attempt=1, next_attempt_at=T0 + timedelta(microseconds=1)
    )

    assert await promote_due_grading_runs(db_session, now=T0) == 1

    await db_session.refresh(due.run)
    await db_session.refresh(not_due.run)
    assert due.run.status == "queued"
    assert due.run.next_attempt_at is None
    assert due.run.attempt == 2  # 不清零——下一次 claim 再 +1
    assert due.run.updated_at == T0
    assert not_due.run.status == "retry_wait"


async def test_reap_then_promote_after_backoff_requeues(db_session, seed) -> None:
    tenant = await seed.tenant(kind="school")
    seeded = await grading_run(
        db_session,
        tenant,
        status="running",
        lease_owner="w-dead",
        lease_expires_at=T0 - timedelta(seconds=1),
        attempt=1,
    )

    await reap_grading_leases(db_session, now=T0, max_attempts=MAX_ATTEMPTS)
    assert await promote_due_grading_runs(db_session, now=T0) == 0  # 退避还没到
    assert await promote_due_grading_runs(db_session, now=T0 + timedelta(seconds=BACKOFF_SECONDS[0])) == 1

    await db_session.refresh(seeded.run)
    assert seeded.run.status == "queued"


# ── select_dispatchable_grading_runs ─────────────────────────────────


async def test_select_dispatchable_orders_by_queued_at_then_id(db_session, seed) -> None:
    tenant = await seed.tenant(kind="school")
    await seed.tenant_settings(tenant, grading_concurrency=10)
    late = await grading_run(db_session, tenant, queued_at=T0 + timedelta(seconds=2))
    early = await grading_run(db_session, tenant, queued_at=T0)
    tie_a = await grading_run(db_session, tenant, queued_at=T0 + timedelta(seconds=1))
    tie_b = await grading_run(db_session, tenant, queued_at=T0 + timedelta(seconds=1))
    tied = sorted([tie_a.run.id, tie_b.run.id])

    candidates = await select_dispatchable_grading_runs(db_session, now=T0, limit=10)

    assert candidates == [
        (tenant.id, early.run.id),
        (tenant.id, tied[0]),
        (tenant.id, tied[1]),
        (tenant.id, late.run.id),
    ]


async def test_select_dispatchable_excludes_grading_paused_tenant_only(db_session, seed) -> None:
    paused = await seed.tenant(kind="school")
    await seed.tenant_settings(paused, grading_paused=True)
    await grading_run(db_session, paused)
    extraction_paused = await seed.tenant(kind="school")
    await seed.tenant_settings(extraction_paused, extraction_paused=True)
    open_run = await grading_run(db_session, extraction_paused)

    candidates = await select_dispatchable_grading_runs(db_session, now=T0, limit=10)

    assert candidates == [(extraction_paused.id, open_run.run.id)]


async def test_select_dispatchable_excludes_disabled_and_soft_deleted_tenants(db_session, seed) -> None:
    """终审 I3：停用 / 软删除租户的 queued 批改运行不进候选，不占 limit。"""
    disabled = await seed.tenant(kind="school", status="disabled")
    deleted = await seed.tenant(kind="school", deleted_at=T0 - timedelta(days=1))
    serving = await seed.tenant(kind="school")
    await grading_run(db_session, disabled, queued_at=T0 - timedelta(minutes=10))
    await grading_run(db_session, deleted, queued_at=T0 - timedelta(minutes=10))
    open_run = await grading_run(db_session, serving, queued_at=T0)

    candidates = await select_dispatchable_grading_runs(db_session, now=T0, limit=1)

    assert candidates == [(serving.id, open_run.run.id)]


async def test_select_dispatchable_respects_headroom(db_session, seed) -> None:
    tenant = await seed.tenant(kind="school")
    await seed.tenant_settings(tenant, grading_concurrency=2)
    await grading_run(
        db_session, tenant, status="running", lease_owner="w-1", lease_expires_at=T0 + LEASE, attempt=1
    )
    # 过期未回收的租约不占容量（与 claim 的计数口径一致）。
    await grading_run(
        db_session, tenant, status="running", lease_owner="w-dead", lease_expires_at=T0, attempt=1
    )
    first = await grading_run(db_session, tenant, queued_at=T0)
    await grading_run(db_session, tenant, queued_at=T0 + timedelta(seconds=1))

    candidates = await select_dispatchable_grading_runs(db_session, now=T0, limit=10)

    assert candidates == [(tenant.id, first.run.id)]


async def test_select_dispatchable_default_concurrency_and_limit(db_session, seed) -> None:
    tenant = await seed.tenant(kind="school")  # 没有 tenant_settings 行 → 默认 4
    for index in range(6):
        await grading_run(db_session, tenant, queued_at=T0 + timedelta(seconds=index))

    assert (
        len(await select_dispatchable_grading_runs(db_session, now=T0, limit=10))
        == settings.grading_default_concurrency
    )
    assert len(await select_dispatchable_grading_runs(db_session, now=T0, limit=2)) == 2


async def test_select_dispatchable_ignores_non_queued(db_session, seed) -> None:
    tenant = await seed.tenant(kind="school")
    await grading_run(db_session, tenant, status="retry_wait", attempt=1, next_attempt_at=T0)
    await grading_run(db_session, tenant, status="failed", attempt=5)
    await grading_run(db_session, tenant, status="complete", attempt=1)

    assert await select_dispatchable_grading_runs(db_session, now=T0, limit=10) == []


# ── record_grading_failure（R20）──────────────────────────────────────


async def _held(db_session, tenant, *, attempt: int = 1, owner: str = "w-1"):
    return await grading_run(
        db_session, tenant, status="running", lease_owner=owner, lease_expires_at=T0 + LEASE, attempt=attempt
    )


async def test_record_retryable_failure_backs_off(db_session, seed) -> None:
    tenant = await seed.tenant(kind="school")
    seeded = await _held(db_session, tenant, attempt=1)

    status = await record_grading_failure(
        db_session,
        run_id=seeded.run.id,
        worker_id="w-1",
        error=ModelTimeoutError("上游 503"),
        now=T0,
        max_attempts=MAX_ATTEMPTS,
    )

    assert status == ExtractionRunStatus.RETRY_WAIT
    run = seeded.run
    await db_session.refresh(run)
    assert run.status == "retry_wait"
    base = BACKOFF_SECONDS[0]
    assert (
        T0 + timedelta(seconds=base)
        <= run.next_attempt_at
        <= T0 + timedelta(seconds=base + min(5.0, base * 0.2))
    )
    assert run.error == "上游 503"
    assert run.error_code == ModelTimeoutError.code
    assert run.lease_owner is None
    assert run.lease_expires_at is None
    assert run.finished_at is None
    assert run.updated_at == T0
    assert await _submission_status(db_session, seeded) == "ai_grading"


async def test_record_failure_honours_retry_after(db_session, seed) -> None:
    tenant = await seed.tenant(kind="school")
    seeded = await _held(db_session, tenant, attempt=1)
    error = ModelTimeoutError("限流")
    error.retry_after_seconds = 60

    await record_grading_failure(
        db_session, run_id=seeded.run.id, worker_id="w-1", error=error, now=T0, max_attempts=MAX_ATTEMPTS
    )

    await db_session.refresh(seeded.run)
    assert seeded.run.next_attempt_at == T0 + timedelta(seconds=60)


async def test_record_failure_at_max_attempts_fails_and_submission_ai_graded(db_session, seed) -> None:
    tenant = await seed.tenant(kind="school")
    seeded = await _held(db_session, tenant, attempt=MAX_ATTEMPTS)

    status = await record_grading_failure(
        db_session,
        run_id=seeded.run.id,
        worker_id="w-1",
        error=ModelTimeoutError("上游 503"),
        now=T0,
        max_attempts=MAX_ATTEMPTS,
    )

    assert status == ExtractionRunStatus.FAILED
    run = seeded.run
    await db_session.refresh(run)
    assert run.status == "failed"
    assert run.next_attempt_at is None
    assert run.finished_at == T0
    assert run.error == "上游 503"
    assert run.error_code == ModelTimeoutError.code
    assert await _submission_status(db_session, seeded) == "ai_graded"


async def test_record_non_retryable_failure_fails_immediately(db_session, seed) -> None:
    """R20：``quota_exceeded`` 之类不可重试错误 → 直接 failed，不等 5 次。"""
    tenant = await seed.tenant(kind="school")
    seeded = await _held(db_session, tenant, attempt=1)

    await record_grading_failure(
        db_session,
        run_id=seeded.run.id,
        worker_id="w-1",
        error=QuotaExceededError(),
        now=T0,
        max_attempts=MAX_ATTEMPTS,
    )

    await db_session.refresh(seeded.run)
    assert seeded.run.status == "failed"
    assert seeded.run.error_code == QuotaExceededError.code
    assert await _submission_status(db_session, seeded) == "ai_graded"


async def test_max_attempts_is_the_callers_not_extractions(db_session, seed) -> None:
    """``task_retry.should_pause`` 的默认上限是识题的 8；批改按传入的上限判——attempt 5 就是最后一次。"""
    tenant = await seed.tenant(kind="school")
    seeded = await _held(db_session, tenant, attempt=5)

    await record_grading_failure(
        db_session,
        run_id=seeded.run.id,
        worker_id="w-1",
        error=ModelTimeoutError("x"),
        now=T0,
        max_attempts=5,
    )

    await db_session.refresh(seeded.run)
    assert seeded.run.status == "failed"


async def test_record_failure_by_zombie_raises_and_changes_nothing(db_session, seed) -> None:
    tenant = await seed.tenant(kind="school")
    settings_row = await seed.tenant_settings(tenant)
    seeded = await _held(db_session, tenant, attempt=1, owner="w-new")

    with pytest.raises(LeaseLostError):
        await record_grading_failure(
            db_session,
            run_id=seeded.run.id,
            worker_id="w-old",
            error=ModelTimeoutError("x"),
            now=T0,
            max_attempts=MAX_ATTEMPTS,
        )
    with pytest.raises(LeaseLostError):  # 原主，但租约已到期
        await record_grading_failure(
            db_session,
            run_id=seeded.run.id,
            worker_id="w-new",
            error=ModelTimeoutError("x"),
            now=T0 + LEASE,
            max_attempts=MAX_ATTEMPTS,
        )

    await db_session.refresh(seeded.run)
    await db_session.refresh(settings_row)
    assert seeded.run.status == "running"
    assert seeded.run.lease_owner == "w-new"
    assert settings_row.grading_failure_streak == 0  # 僵尸的失败不计入熔断


# ── 熔断（R6/R20）─────────────────────────────────────────────────────


async def test_three_failures_pause_grading_but_never_touch_extraction(db_session, seed) -> None:
    tenant = await seed.tenant(kind="school")
    settings_row = await seed.tenant_settings(tenant, extraction_failure_streak=2)
    runs = [await _held(db_session, tenant, attempt=1) for _ in range(3)]

    for index, seeded in enumerate(runs):
        await record_grading_failure(
            db_session,
            run_id=seeded.run.id,
            worker_id="w-1",
            error=ModelTimeoutError(f"上游 503 #{index}"),
            now=T0 + timedelta(seconds=index),
            max_attempts=MAX_ATTEMPTS,
        )
        await db_session.refresh(settings_row)
        assert settings_row.grading_paused is (index == 2)

    assert settings_row.grading_failure_streak == 3
    assert settings_row.grading_paused_at == T0 + timedelta(seconds=2)
    assert "连续 3 次自动给分失败" in settings_row.grading_pause_reason
    assert "上游 503 #2" in settings_row.grading_pause_reason
    assert "AI" not in settings_row.grading_pause_reason  # 界面文案不写「AI」
    # R6：批改失败不会暂停识题，识题的计数也原样不动。
    assert settings_row.extraction_paused is False
    assert settings_row.extraction_failure_streak == 2
    assert settings_row.extraction_pause_reason is None
    assert settings_row.extraction_paused_at is None


async def test_circuit_threshold_comes_from_settings(
    db_session, seed, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "grading_circuit_threshold", 2)
    tenant = await seed.tenant(kind="school")
    settings_row = await seed.tenant_settings(tenant)

    for seeded in [await _held(db_session, tenant) for _ in range(2)]:
        await record_grading_failure(
            db_session,
            run_id=seeded.run.id,
            worker_id="w-1",
            error=ModelTimeoutError("x"),
            now=T0,
            max_attempts=MAX_ATTEMPTS,
        )

    await db_session.refresh(settings_row)
    assert settings_row.grading_paused is True
    assert "连续 2 次自动给分失败" in settings_row.grading_pause_reason


async def test_circuit_creates_settings_row_when_missing(db_session, seed) -> None:
    tenant = await seed.tenant(kind="school")
    seeded = await _held(db_session, tenant)

    await record_grading_failure(
        db_session,
        run_id=seeded.run.id,
        worker_id="w-1",
        error=ModelTimeoutError("x"),
        now=T0,
        max_attempts=MAX_ATTEMPTS,
    )

    row = await db_session.get(TenantSettings, tenant.id)
    assert row is not None
    assert row.grading_failure_streak == 1


async def test_circuit_stops_counting_once_paused(db_session, seed) -> None:
    tenant = await seed.tenant(kind="school")
    settings_row = await seed.tenant_settings(
        tenant, grading_paused=True, grading_failure_streak=3, grading_pause_reason="已暂停"
    )
    seeded = await _held(db_session, tenant)

    await record_grading_failure(
        db_session,
        run_id=seeded.run.id,
        worker_id="w-1",
        error=ModelTimeoutError("x"),
        now=T0,
        max_attempts=MAX_ATTEMPTS,
    )

    await db_session.refresh(settings_row)
    await db_session.refresh(seeded.run)
    assert settings_row.grading_failure_streak == 3
    assert settings_row.grading_pause_reason == "已暂停"
    assert seeded.run.status == "retry_wait"  # 运行本身照常记账


async def test_extraction_circuit_never_touches_grading_columns(db_session, seed) -> None:
    """反方向同样钉住：识题熔断跳闸，批改列原样不动。"""
    tenant = await seed.tenant(kind="school")
    settings_row = await seed.tenant_settings(tenant, grading_failure_streak=1)

    for _ in range(settings.extraction_circuit_threshold):
        await record_extraction_failure(db_session, tenant.id, last_error="连接超时", now=T0)

    await db_session.refresh(settings_row)
    assert settings_row.extraction_paused is True
    assert settings_row.grading_paused is False
    assert settings_row.grading_failure_streak == 1
    assert settings_row.grading_pause_reason is None


async def test_reset_grading_failure_streak(db_session, seed) -> None:
    tenant = await seed.tenant(kind="school")
    settings_row = await seed.tenant_settings(tenant, grading_failure_streak=2, extraction_failure_streak=2)

    await reset_grading_failure_streak(db_session, tenant_id=tenant.id, now=T0)

    await db_session.refresh(settings_row)
    assert settings_row.grading_failure_streak == 0
    assert settings_row.extraction_failure_streak == 2


async def test_reset_grading_failure_streak_keeps_streak_while_paused(db_session, seed) -> None:
    tenant = await seed.tenant(kind="school")
    settings_row = await seed.tenant_settings(tenant, grading_paused=True, grading_failure_streak=3)

    await reset_grading_failure_streak(db_session, tenant_id=tenant.id, now=T0)

    await db_session.refresh(settings_row)
    assert settings_row.grading_failure_streak == 3


async def test_resume_grading_clears_pause_and_streak_only(db_session, seed) -> None:
    tenant = await seed.tenant(kind="school")
    settings_row = await seed.tenant_settings(
        tenant,
        grading_paused=True,
        grading_pause_reason="连续 3 次自动给分失败",
        grading_paused_at=T0,
        grading_failure_streak=3,
        extraction_paused=True,
        extraction_pause_reason="手动暂停",
        extraction_failure_streak=1,
    )
    queued = await grading_run(db_session, tenant)

    await resume_grading(db_session, tenant_id=tenant.id)

    await db_session.refresh(settings_row)
    assert settings_row.grading_paused is False
    assert settings_row.grading_pause_reason is None
    assert settings_row.grading_paused_at is None
    assert settings_row.grading_failure_streak == 0
    assert settings_row.extraction_paused is True
    assert settings_row.extraction_pause_reason == "手动暂停"
    assert settings_row.extraction_failure_streak == 1
    # 暂停期间运行一直停在 queued（批改不用 paused 态，R7）——恢复后立刻可分发。
    assert await select_dispatchable_grading_runs(db_session, now=T0, limit=10) == [
        (tenant.id, queued.run.id)
    ]


async def test_resume_grading_without_settings_row_is_noop(db_session, seed) -> None:
    tenant = await seed.tenant(kind="school")

    await resume_grading(db_session, tenant_id=tenant.id)

    assert await db_session.get(TenantSettings, tenant.id) is None


async def test_record_failure_then_teacher_retry_shape(db_session, seed) -> None:
    """R7：「重新自动给分」复用同一行（failed → queued、attempt = 0）。

    这里只验证 failed 行被重排后能再被领、attempt 从 1 重新数。
    """
    from jianti_adapters.queue.grading_lease import claim_grading_run

    tenant = await seed.tenant(kind="school")
    seeded = await _held(db_session, tenant, attempt=MAX_ATTEMPTS)
    await record_grading_failure(
        db_session,
        run_id=seeded.run.id,
        worker_id="w-1",
        error=ModelTimeoutError("x"),
        now=T0,
        max_attempts=MAX_ATTEMPTS,
    )
    await db_session.execute(
        update(GradingRun).where(GradingRun.id == seeded.run.id).values(status="queued", attempt=0)
    )

    claimed = await claim_grading_run(db_session, run_id=seeded.run.id, worker_id="w-2", now=T0)

    assert claimed is not None
    assert claimed.attempt == 1


# ── enqueue_grading_signal（真实 Redis）──────────────────────────────


@pytest_asyncio.fixture(loop_scope="session")
async def redis_conn() -> AsyncIterator[redis_asyncio.Redis]:
    """同 ``test_dispatch.py::redis_conn``：连不上就跳过，不把「本地没起 Redis」报成红。"""
    client = redis_asyncio.Redis.from_url(settings.redis_url, decode_responses=True)
    try:
        await client.ping()
    except Exception as exc:
        await client.aclose()
        pytest.skip(f"Redis 不可达（{settings.redis_url}），跳过需要真实 Redis 的测试：{exc}")
    try:
        yield client
    finally:
        await client.aclose()


async def test_enqueue_grading_lands_on_grade_queue_with_short_ttl(redis_conn: redis_asyncio.Redis) -> None:
    run_id = uuid4()
    job_id = f"grade:{run_id}"
    pool = await create_pool(RedisSettings.from_dsn(settings.redis_url))
    try:
        queue = ArqTaskQueue(pool)
        assert await queue.enqueue_grading(tenant_id=uuid4(), run_id=run_id) is True
        # 同一运行的第二个信号被 arq 的 job id 去重——返回 False 不是失败。
        assert await enqueue_grading_signal(pool, run_id) is False

        assert await redis_conn.zscore(GRADING_QUEUE_NAME, job_id) is not None
        assert await redis_conn.zscore("jianti:extract", job_id) is None
        ttl = await redis_conn.ttl(f"arq:job:{job_id}")
        assert 0 < ttl <= GRADING_SIGNAL_EXPIRES_SECONDS
    finally:
        await pool.delete(f"arq:job:{job_id}", f"arq:in-progress:{job_id}", f"arq:result:{job_id}")
        await pool.zrem(GRADING_QUEUE_NAME, job_id)
        await pool.aclose()
