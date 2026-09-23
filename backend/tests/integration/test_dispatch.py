"""``jianti_adapters/queue/maintenance.py``（租约回收、暂停归位、到点提升、派发候选）

与 ``jianti_adapters/queue/circuit.py``（熔断、手动暂停/恢复）。docs/rebuild/08 §2.3/§4，
stage 08 T11。

全部用 ``db_session``/``seed`` 跑——单事务内的正确性测试，不需要 ``test_claim_concurrency.
py`` 那种真实多连接（这里测的是"SQL 逻辑对不对"，不是"多个连接竞争时谁赢"）。全部用
``:now`` 绑定参数控制时钟，不依赖真实系统时间。
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

from jianti_adapters.queue.circuit import (
    pause_tenant,
    record_extraction_failure,
    reset_extraction_failure_streak,
    resume_tenant,
)
from jianti_adapters.queue.maintenance import (
    park_paused_tenants,
    promote_due_jobs,
    reap_job_leases,
    reap_run_leases,
    select_dispatchable,
)
from jianti_core.config import settings

T0 = datetime(2026, 1, 1, 12, 0, tzinfo=UTC)


# ── reap_job_leases ──────────────────────────────────────────────────


async def test_reap_job_leases_requeues_expired_lease_below_max_attempts(db_session, seed) -> None:
    job = await seed.document_job(
        status="processing",
        lease_owner="w-dead",
        lease_expires_at=T0 - timedelta(seconds=1),
        attempt=3,
    )

    reaped = await reap_job_leases(db_session, now=T0, max_attempts=settings.extraction_max_attempts)

    assert [r.document_id for r in reaped] == [job.document_id]
    assert reaped[0].new_status == "retry_wait"
    assert reaped[0].attempt == 3

    await db_session.refresh(job)
    assert job.status == "retry_wait"
    assert job.next_attempt_at == T0  # 立即可再领，不额外退避
    assert job.lease_owner is None
    assert job.lease_expires_at is None


async def test_reap_job_leases_fails_job_at_max_attempts(db_session, seed) -> None:
    job = await seed.document_job(
        status="processing",
        lease_owner="w-dead",
        lease_expires_at=T0 - timedelta(seconds=1),
        attempt=settings.extraction_max_attempts,
    )

    reaped = await reap_job_leases(db_session, now=T0, max_attempts=settings.extraction_max_attempts)

    assert [r.document_id for r in reaped] == [job.document_id]
    assert reaped[0].new_status == "failed"

    await db_session.refresh(job)
    assert job.status == "failed"
    assert job.next_attempt_at is None
    assert job.lease_owner is None
    assert job.lease_expires_at is None


async def test_reap_job_leases_ignores_live_lease(db_session, seed) -> None:
    job = await seed.document_job(
        status="processing", lease_owner="w-1", lease_expires_at=T0 + timedelta(seconds=60), attempt=1
    )

    reaped = await reap_job_leases(db_session, now=T0, max_attempts=settings.extraction_max_attempts)

    assert reaped == []
    await db_session.refresh(job)
    assert job.status == "processing"


# ── reap_run_leases ──────────────────────────────────────────────────


async def test_reap_run_leases_requeues_expired_running_run(db_session, seed) -> None:
    tenant = await seed.tenant()
    document = await seed.document(tenant.id)
    run = await seed.extraction_run(
        document,
        1,
        status="running",
        lease_owner="w-dead",
        lease_expires_at=T0 - timedelta(seconds=1),
        attempt=2,
    )

    reaped = await reap_run_leases(db_session, now=T0)

    assert list(reaped) == [run.id]
    await db_session.refresh(run)
    assert run.status == "retry_wait"
    assert run.next_attempt_at == T0
    assert run.lease_owner is None
    assert run.lease_expires_at is None


async def test_reap_run_leases_ignores_live_lease(db_session, seed) -> None:
    tenant = await seed.tenant()
    document = await seed.document(tenant.id)
    run = await seed.extraction_run(
        document, 1, status="running", lease_owner="w-1", lease_expires_at=T0 + timedelta(seconds=60)
    )

    reaped = await reap_run_leases(db_session, now=T0)

    assert reaped == []
    await db_session.refresh(run)
    assert run.status == "running"


# ── park_paused_tenants ──────────────────────────────────────────────


async def test_park_paused_tenants_parks_queued_and_retry_wait_but_not_processing(db_session, seed) -> None:
    tenant = await seed.tenant()
    await seed.tenant_settings(tenant, extraction_paused=True)
    queued_document = await seed.document(tenant.id)
    retry_document = await seed.document(tenant.id)
    processing_document = await seed.document(tenant.id)

    queued_job = await seed.document_job(queued_document, status="queued", attempt=0)
    retry_job = await seed.document_job(
        retry_document, status="retry_wait", attempt=1, next_attempt_at=T0 + timedelta(seconds=30)
    )
    processing_job = await seed.document_job(
        processing_document,
        status="processing",
        lease_owner="w-live",
        lease_expires_at=T0 + timedelta(seconds=60),
        attempt=1,
    )

    parked = await park_paused_tenants(db_session)

    assert set(parked) == {queued_job.document_id, retry_job.document_id}

    await db_session.refresh(queued_job)
    await db_session.refresh(retry_job)
    await db_session.refresh(processing_job)
    assert queued_job.status == "paused"
    assert queued_job.next_attempt_at is None
    assert retry_job.status == "paused"
    assert retry_job.next_attempt_at is None
    # processing 绝不能被碰——暂停不能从活着的 worker 手里抢走租约。
    assert processing_job.status == "processing"
    assert processing_job.lease_owner == "w-live"
    assert processing_job.lease_expires_at == T0 + timedelta(seconds=60)


async def test_park_paused_tenants_ignores_unpaused_tenants(db_session, seed) -> None:
    tenant = await seed.tenant()
    await seed.tenant_settings(tenant, extraction_paused=False)
    document = await seed.document(tenant.id)
    job = await seed.document_job(document, status="queued", attempt=0)

    parked = await park_paused_tenants(db_session)

    assert parked == []
    await db_session.refresh(job)
    assert job.status == "queued"


# ── promote_due_jobs ─────────────────────────────────────────────────


async def test_promote_due_jobs_requeues_due_retry_wait_below_max_attempts(db_session, seed) -> None:
    job = await seed.document_job(
        status="retry_wait", attempt=2, next_attempt_at=T0 - timedelta(seconds=1)
    )

    promoted = await promote_due_jobs(db_session, now=T0, max_attempts=settings.extraction_max_attempts)

    assert list(promoted) == [job.document_id]
    await db_session.refresh(job)
    assert job.status == "queued"
    assert job.next_attempt_at is None


async def test_promote_due_jobs_fails_job_at_max_attempts(db_session, seed) -> None:
    job = await seed.document_job(
        status="retry_wait",
        attempt=settings.extraction_max_attempts,
        next_attempt_at=T0 - timedelta(seconds=1),
    )

    promoted = await promote_due_jobs(db_session, now=T0, max_attempts=settings.extraction_max_attempts)

    assert list(promoted) == [job.document_id]
    await db_session.refresh(job)
    assert job.status == "failed"
    assert job.next_attempt_at is None


async def test_promote_due_jobs_ignores_not_yet_due(db_session, seed) -> None:
    job = await seed.document_job(
        status="retry_wait", attempt=1, next_attempt_at=T0 + timedelta(seconds=1)
    )

    promoted = await promote_due_jobs(db_session, now=T0, max_attempts=settings.extraction_max_attempts)

    assert promoted == []
    await db_session.refresh(job)
    assert job.status == "retry_wait"


# ── select_dispatchable ──────────────────────────────────────────────


async def test_select_dispatchable_respects_capacity_and_order(db_session, seed) -> None:
    tenant = await seed.tenant()
    await seed.tenant_settings(tenant, extraction_concurrency=2)

    low_priority = await seed.document(tenant.id)
    high_priority = await seed.document(tenant.id)
    older_same_priority = await seed.document(tenant.id)
    newer_same_priority = await seed.document(tenant.id)

    await seed.document_job(low_priority, status="queued", priority=0, queued_at=T0)
    await seed.document_job(high_priority, status="queued", priority=10, queued_at=T0)
    older_job = await seed.document_job(
        older_same_priority, status="queued", priority=5, queued_at=T0 - timedelta(seconds=10)
    )
    await seed.document_job(newer_same_priority, status="queued", priority=5, queued_at=T0)

    candidates = await select_dispatchable(db_session, now=T0)

    assert [c.document_id for c in candidates] == [
        high_priority.id,
        older_job.document_id,
    ]
    assert all(c.tenant_id == tenant.id for c in candidates)


async def test_select_dispatchable_excludes_paused_tenant(db_session, seed) -> None:
    tenant = await seed.tenant()
    await seed.tenant_settings(tenant, extraction_paused=True)
    document = await seed.document(tenant.id)
    await seed.document_job(document, status="queued")

    candidates = await select_dispatchable(db_session, now=T0)

    assert candidates == []


async def test_select_dispatchable_excludes_expired_lease_from_active_count(db_session, seed) -> None:
    tenant = await seed.tenant()
    await seed.tenant_settings(tenant, extraction_concurrency=1)
    dead_document = await seed.document(tenant.id)
    queued_document = await seed.document(tenant.id)

    await seed.document_job(
        dead_document,
        status="processing",
        lease_owner="w-dead",
        lease_expires_at=T0 - timedelta(seconds=1),
        attempt=1,
    )
    queued_job = await seed.document_job(queued_document, status="queued")

    candidates = await select_dispatchable(db_session, now=T0)

    assert [c.document_id for c in candidates] == [queued_job.document_id]


async def test_select_dispatchable_zero_headroom_yields_no_candidates(db_session, seed) -> None:
    tenant = await seed.tenant()
    await seed.tenant_settings(tenant, extraction_concurrency=1)
    busy_document = await seed.document(tenant.id)
    queued_document = await seed.document(tenant.id)

    await seed.document_job(
        busy_document,
        status="processing",
        lease_owner="w-live",
        lease_expires_at=T0 + timedelta(seconds=60),
        attempt=1,
    )
    await seed.document_job(queued_document, status="queued")

    candidates = await select_dispatchable(db_session, now=T0)

    assert candidates == []


async def test_select_dispatchable_respects_fanout(db_session, seed) -> None:
    tenant = await seed.tenant()
    await seed.tenant_settings(tenant, extraction_concurrency=10)
    for i in range(5):
        document = await seed.document(tenant.id)
        await seed.document_job(document, status="queued", priority=0, queued_at=T0 + timedelta(seconds=i))

    candidates = await select_dispatchable(db_session, now=T0, fanout=2)

    assert len(candidates) == 2


# ── circuit.py: record_extraction_failure / reset_extraction_failure_streak ──


async def test_record_extraction_failure_trips_circuit_on_third_failure(db_session, seed) -> None:
    tenant = await seed.tenant()
    settings_row = await seed.tenant_settings(tenant)

    tripped_1 = await record_extraction_failure(db_session, tenant.id, last_error="连接超时", now=T0)
    tripped_2 = await record_extraction_failure(db_session, tenant.id, last_error="连接超时", now=T0)
    tripped_3 = await record_extraction_failure(db_session, tenant.id, last_error="连接超时", now=T0)

    assert (tripped_1, tripped_2, tripped_3) == (False, False, True)

    await db_session.refresh(settings_row)
    assert settings_row.extraction_failure_streak == 3
    assert settings_row.extraction_paused is True
    assert "连续 3 次识别请求失败" in settings_row.extraction_pause_reason
    assert "连接超时" in settings_row.extraction_pause_reason
    assert settings_row.extraction_paused_at == T0


async def test_record_extraction_failure_stops_counting_once_paused(db_session, seed) -> None:
    tenant = await seed.tenant()
    settings_row = await seed.tenant_settings(
        tenant, extraction_paused=True, extraction_failure_streak=7, extraction_pause_reason="已暂停"
    )

    tripped = await record_extraction_failure(db_session, tenant.id, last_error="再次失败", now=T0)

    assert tripped is False
    await db_session.refresh(settings_row)
    assert settings_row.extraction_failure_streak == 7  # 没有继续往上跳


async def test_record_extraction_failure_parks_queued_and_retry_wait_jobs_on_trip(db_session, seed) -> None:
    tenant = await seed.tenant()
    await seed.tenant_settings(tenant, extraction_failure_streak=2)
    document = await seed.document(tenant.id)
    job = await seed.document_job(document, status="queued", attempt=0)

    tripped = await record_extraction_failure(db_session, tenant.id, last_error="连接超时", now=T0)

    assert tripped is True
    await db_session.refresh(job)
    assert job.status == "paused"


async def test_reset_extraction_failure_streak_clears_nonzero_streak(db_session, seed) -> None:
    tenant = await seed.tenant()
    settings_row = await seed.tenant_settings(tenant, extraction_failure_streak=2)

    await reset_extraction_failure_streak(db_session, tenant.id, now=T0)

    await db_session.refresh(settings_row)
    assert settings_row.extraction_failure_streak == 0


async def test_reset_extraction_failure_streak_is_noop_when_already_zero(db_session, seed) -> None:
    tenant = await seed.tenant()
    settings_row = await seed.tenant_settings(tenant, extraction_failure_streak=0, updated_at=T0)

    await reset_extraction_failure_streak(db_session, tenant.id, now=T0 + timedelta(days=1))

    await db_session.refresh(settings_row)
    assert settings_row.extraction_failure_streak == 0
    assert settings_row.updated_at == T0  # 没有被无意义地改写


async def test_reset_extraction_failure_streak_is_noop_when_paused(db_session, seed) -> None:
    tenant = await seed.tenant()
    settings_row = await seed.tenant_settings(
        tenant, extraction_paused=True, extraction_failure_streak=3
    )

    await reset_extraction_failure_streak(db_session, tenant.id, now=T0)

    await db_session.refresh(settings_row)
    assert settings_row.extraction_failure_streak == 3  # 暂停期间的 streak 保留給教师看


# ── circuit.py: pause_tenant / resume_tenant ─────────────────────────


async def test_pause_tenant_parks_jobs_and_resets_streak(db_session, seed) -> None:
    tenant = await seed.tenant()
    settings_row = await seed.tenant_settings(tenant, extraction_failure_streak=5)
    queued_document = await seed.document(tenant.id)
    retry_document = await seed.document(tenant.id)
    queued_job = await seed.document_job(queued_document, status="queued", attempt=0)
    retry_job = await seed.document_job(
        retry_document, status="retry_wait", attempt=2, next_attempt_at=T0 + timedelta(seconds=30)
    )

    parked_count = await pause_tenant(db_session, tenant.id, reason="手动暂停", now=T0)

    assert parked_count == 2
    await db_session.refresh(settings_row)
    assert settings_row.extraction_paused is True
    assert settings_row.extraction_pause_reason == "手动暂停"
    assert settings_row.extraction_paused_at == T0
    assert settings_row.extraction_failure_streak == 0

    await db_session.refresh(queued_job)
    await db_session.refresh(retry_job)
    assert queued_job.status == "paused"
    assert retry_job.status == "paused"


async def test_pause_tenant_creates_settings_row_when_missing(db_session, seed) -> None:
    tenant = await seed.tenant()  # 故意不调用 seed.tenant_settings

    parked_count = await pause_tenant(db_session, tenant.id, reason="手动暂停", now=T0)

    assert parked_count == 0


async def test_resume_tenant_requeues_paused_jobs_and_clears_backoff(db_session, seed) -> None:
    tenant = await seed.tenant()
    settings_row = await seed.tenant_settings(
        tenant,
        extraction_paused=True,
        extraction_pause_reason="已暂停",
        extraction_paused_at=T0 - timedelta(hours=1),
        extraction_failure_streak=3,
    )
    document = await seed.document(tenant.id)
    job = await seed.document_job(
        document,
        status="paused",
        attempt=6,
        last_error="之前失败过",
    )

    resumed_count = await resume_tenant(db_session, tenant.id, now=T0)

    assert resumed_count == 1
    await db_session.refresh(settings_row)
    assert settings_row.extraction_paused is False
    assert settings_row.extraction_pause_reason is None
    assert settings_row.extraction_paused_at is None
    assert settings_row.extraction_failure_streak == 0

    await db_session.refresh(job)
    assert job.status == "queued"
    assert job.attempt == 0  # 教师从 MAX_ATTEMPTS 里逃出来的手动出口
    assert job.next_attempt_at is None
    assert job.last_error is None


async def test_resume_tenant_ignores_non_paused_jobs(db_session, seed) -> None:
    tenant = await seed.tenant()
    await seed.tenant_settings(tenant, extraction_paused=True)
    queued_document = await seed.document(tenant.id)
    queued_job = await seed.document_job(queued_document, status="queued", attempt=0)

    resumed_count = await resume_tenant(db_session, tenant.id, now=T0)

    assert resumed_count == 0
    await db_session.refresh(queued_job)
    assert queued_job.status == "queued"
