"""``jianti_adapters/queue/maintenance.py``（租约回收、暂停归位、到点提升、派发候选）

与 ``jianti_adapters/queue/circuit.py``（熔断、手动暂停/恢复）。docs/rebuild/08 §2.3/§4，
stage 08 T11。

全部用 ``db_session``/``seed`` 跑——单事务内的正确性测试，不需要 ``test_claim_concurrency.
py`` 那种真实多连接（这里测的是"SQL 逻辑对不对"，不是"多个连接竞争时谁赢"）。全部用
``:now`` 绑定参数控制时钟，不依赖真实系统时间。

文件末尾「clear_stale_dispatch_keys」一节是 stage 08 T17 fix round 1 finding 1 的回归
测试，是本文件里唯一真正连真实 Redis（不只是 Postgres）的部分——见 ``redis_conn``
fixture 与其后几个测试的 docstring。再往后「_expires 绑定」一节是 T17 fix round 2
finding 3：直接读 Redis 里的真实 TTL，断言 round 1/round 2 加上的 ``_expires`` 绑定
确实传导到了 Redis 层，而不是只测"调用不报错"。
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
import pytest_asyncio
import redis.asyncio as redis_asyncio
from arq import create_pool
from arq.connections import RedisSettings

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
from jianti_adapters.queue.pool import (
    DISPATCH_SIGNAL_EXPIRES_SECONDS,
    QUEUE_NAME,
    ArqTaskQueue,
    clear_stale_dispatch_keys,
    enqueue_extraction_signal,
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


async def test_select_dispatchable_excludes_disabled_and_soft_deleted_tenants(db_session, seed) -> None:
    """终审 I3：停用 / 软删除租户的 queued 任务不进候选——worker 入口会短路、任务行原样留下，若被选中，
    它们（按最老优先）一跳接一跳地占满 fanout，正常租户的识题就停了。"""
    disabled = await seed.tenant(status="disabled")
    deleted = await seed.tenant(deleted_at=T0 - timedelta(days=1))
    serving = await seed.tenant()
    for tenant in (disabled, deleted, serving):
        await seed.tenant_settings(tenant, extraction_concurrency=5)
    await seed.document_job(
        await seed.document(disabled.id), status="queued", queued_at=T0 - timedelta(minutes=10)
    )
    await seed.document_job(
        await seed.document(deleted.id), status="queued", queued_at=T0 - timedelta(minutes=10)
    )
    serving_job = await seed.document_job(await seed.document(serving.id), status="queued", queued_at=T0)

    candidates = await select_dispatchable(db_session, now=T0, fanout=1)

    assert [c.document_id for c in candidates] == [serving_job.document_id]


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


async def test_circuit_pause_reason_quotes_the_configured_threshold_not_the_default(
    db_session, seed, monkeypatch: pytest.MonkeyPatch
) -> None:
    """终审复核 new minor A：``EXTRACTION_CIRCUIT_THRESHOLD`` 是运营在上游抽风时临时

    放宽用的环境变量。调用点此前只把它传给 ``record_failure()``（决定何时暂停），却让
    ``circuit_message()`` 用领域默认值 3 生成教师可见的文案——阈值调成 5 时暂停确实发生
    在第 5 次，文案却还写着「连续 3 次」。这条测试从数据库里读回真正落库的那句话来断言。
    """
    monkeypatch.setattr(settings, "extraction_circuit_threshold", 5)
    tenant = await seed.tenant()
    settings_row = await seed.tenant_settings(tenant)

    tripped = [
        await record_extraction_failure(db_session, tenant.id, last_error="上游 503", now=T0)
        for _ in range(5)
    ]

    assert tripped == [False, False, False, False, True]
    await db_session.refresh(settings_row)
    assert settings_row.extraction_paused is True
    assert "连续 5 次识别请求失败" in settings_row.extraction_pause_reason
    assert "连续 3 次" not in settings_row.extraction_pause_reason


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


# ── clear_stale_dispatch_keys（stage 08 T17 fix round 1 finding 1） ──────────
#
# 真实 docker kill 场景的回归测试：一次 SIGKILL 会让 arq 自己的
# Worker.finish_job()/finish_failed_job()（清理 arq:job:<id>/arq:in-progress:<id>
# 两个键）永远跑不到——这两个键就此孤儿化,后续所有 enqueue_job() 调用都会被无声拒绝。
# 下面用真实 Redis（不是内存假客户端）手工种下这个孤儿态,复现的正是这份 bug 报告里
# 那次真实 docker kill 之后连续观察 3 分钟以上 document_jobs 仍卡在 queued 的现象。


@pytest_asyncio.fixture(loop_scope="session")
async def redis_conn() -> AsyncIterator[redis_asyncio.Redis]:
    """真实 Redis 连接——下面两个测试要验证的是"孤儿键真的被删掉"以及"一次真实

    enqueue_job() 调用在清理前后的行为差异"，内存假 Redis（tests/unit/test_pool.py
    已经用假客户端覆盖了 clear_stale_dispatch_keys 的 no-op 安全性）测不出这两件事。

    ``settings.redis_url`` 默认 ``redis://localhost:6379/0``——本机开发环境已确认
    可达。连不上时干净跳过，不让"本地没起 Redis"变成一次误导性的红色集成测试失败
    （与 ``conftest.py`` 里 ``pg_dsn`` 处理"没设 JIANTI_TEST_DATABASE_URL"的方式
    一致：跳过，不是报错）。
    """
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


async def test_clear_stale_dispatch_keys_removes_orphaned_arq_keys_after_reap(
    db_session, seed, redis_conn: redis_asyncio.Redis
) -> None:
    """``document_jobs`` 的 ``processing`` 租约已过期（模拟被 SIGKILL 杀死的

    worker），同时 Redis 里手工种下一对孤儿 arq 键（模拟 arq 自己的
    ``Worker.finish_job()``/``finish_failed_job()`` 从未跑到，不需要真的跑一次 arq
    worker 才能复现）。``reap_job_leases`` 必须像 fix 之前一样正确把它回收成
    ``retry_wait``（a：没有回归），``clear_stale_dispatch_keys`` 必须把这两个键真正
    删掉（b：这正是解除"document_jobs 状态健康、但 enqueue_job() 永远被孤儿键拒绝"
    这个僵局的唯一手段）。
    """
    job = await seed.document_job(
        status="processing",
        lease_owner="w-dead",
        lease_expires_at=T0 - timedelta(seconds=1),
        attempt=2,
    )
    document_id = job.document_id
    job_key = f"arq:job:extract:{document_id}"
    in_progress_key = f"arq:in-progress:extract:{document_id}"

    # 手工种下孤儿键——docker kill 会在 Redis 里留下的真实状态（TTL 数值取自 arq
    # 0.28.0 真实默认值：arq:job:* 约 24 小时，arq:in-progress:* 是
    # job_timeout + 10s，这里的具体秒数不影响断言，只是贴近真实）。
    await redis_conn.set(job_key, "dummy", ex=86400)
    await redis_conn.set(in_progress_key, "dummy", ex=3600)

    reaped = await reap_job_leases(db_session, now=T0, max_attempts=settings.extraction_max_attempts)

    # a. Postgres 侧仍然按 fix 之前的逻辑正确回收——这个 fix 不能引入回归。
    assert [r.document_id for r in reaped] == [document_id]
    assert reaped[0].new_status == "retry_wait"
    await db_session.refresh(job)
    assert job.status == "retry_wait"
    assert job.lease_owner is None

    for reaped_job in reaped:
        await clear_stale_dispatch_keys(redis_conn, reaped_job.document_id)

    # b. 两个孤儿键必须消失。
    assert await redis_conn.exists(job_key) == 0
    assert await redis_conn.exists(in_progress_key) == 0


async def test_clear_stale_dispatch_keys_unblocks_a_real_enqueue_job(
    db_session, seed, redis_conn: redis_asyncio.Redis
) -> None:
    """最直接的证明：同一个 ``document_id`` 的真实 ``enqueue_job()`` 调用

    （用 arq 真实的 ``create_pool``/``ArqRedis``，不是假实现），在孤儿键清理前返回
    ``None``——这正是 bug 报告的核心症状本体："document_jobs 已经正确回到 queued，
    但 dispatch_tick 每一跳的 enqueue_job() 都静默无效"；清理之后返回一个真正的
    ``Job``——bug 解除。

    T17 fix round 2 finding 2——之前这里的注释把"重新入队被拒绝"错误地归因于下面
    手工种下的 ``arq:in-progress:<id>`` 键。对着 arq 0.28.0 真实源码
    （``arq/connections.py::ArqRedis.enqueue_job()``）核实过：它的拒绝条件是
    ``pipe.exists(job_key, result_key)``，**从不检查** in-progress 键。真正让下面
    ``blocked`` 断言成立的，是本测试自己第一次 ``enqueue_job()`` 调用（``first``，
    没有传 ``_expires``，用的是 arq 默认约 24 小时 TTL）留下的 ``arq:job:<id>``
    键——这才是复现 bug 本体的那一个键，``in-progress`` 键在这条 ``blocked``
    断言里完全不参与判定，即使不种它，``blocked is None`` 依然成立。

    ``in-progress`` 键是真实存在、也确实需要清理的另一个问题，只是它卡的不是
    ``enqueue_job()``，而是 ``Worker.start_jobs()``（同一份 ``arq/worker.py``）：
    它在真正启动一个已经在队列里的 job 之前会检查
    ``ongoing_exists = await pipe.exists(in_progress_key)``，为真就 ``continue``
    跳过启动——同一个孤儿键场景下，即便某次 ``enqueue_job()`` 侥幸成功把 job
    塞回了队列，一个没清理的陈旧 in-progress 键仍会让真实 worker 悄悉略过它，
    不会真正执行。下面单独断言 ``clear_stale_dispatch_keys`` 确实删掉了这个键
    （不止 job 键），但这只证明"键被删了"，不证明"删了之后 start_jobs() 真的会
    去启动这个 job"——后者需要真正起一个 arq ``Worker`` 才能证明，本测试为了
    保持轻量没有这么做，如实标注这个边界，不过度声称。
    """
    job = await seed.document_job(
        status="processing",
        lease_owner="w-dead",
        lease_expires_at=T0 - timedelta(seconds=1),
        attempt=1,
    )
    document_id = job.document_id
    job_id = f"extract:{document_id}"

    pool = await create_pool(RedisSettings.from_dsn(settings.redis_url), default_queue_name=QUEUE_NAME)
    try:
        first = await pool.enqueue_job(
            "extract_document", str(document_id), _job_id=job_id, _queue_name=QUEUE_NAME, _job_try=1
        )
        assert first is not None  # 第一次入队成功——建立 arq:job:<id> 这个键（没有
        # 传 _expires，默认约 24 小时 TTL——下面 blocked 断言实际卡在的就是这个键）

        # 模拟 docker kill：worker 已经开始跑这个任务（arq:in-progress:<id> 已经
        # 写入），但从未跑到 finish_job()/finish_failed_job()，两个键都留在 Redis 里
        # 不会被自动清理。这个键不参与下面 blocked 的判定（见本测试 docstring），
        # 种下它只是为了让下面「清理后 in-progress 键也消失」这条断言有意义。
        await pool.set(f"arq:in-progress:{job_id}", "dummy", ex=3600)

        blocked = await pool.enqueue_job(
            "extract_document", str(document_id), _job_id=job_id, _queue_name=QUEUE_NAME
        )
        # 复现 bug 本体：arq:job:<id> 这个孤儿键还在（来自上面的 first 调用），
        # 重新入队被无声拒绝——与 in-progress 键无关，见本测试 docstring。
        assert blocked is None

        reaped = await reap_job_leases(db_session, now=T0, max_attempts=settings.extraction_max_attempts)
        assert [r.document_id for r in reaped] == [document_id]

        for reaped_job in reaped:
            await clear_stale_dispatch_keys(pool, reaped_job.document_id)

        # in-progress 键被真正删掉了——这是 clear_stale_dispatch_keys 对
        # Worker.start_jobs() 那个不同问题的贡献（见 docstring），不是靠上面
        # unblocked 断言顺带证明的。
        assert await pool.exists(f"arq:in-progress:{job_id}") == 0

        unblocked = await pool.enqueue_job(
            "extract_document", str(document_id), _job_id=job_id, _queue_name=QUEUE_NAME
        )
        assert unblocked is not None  # bug 解除：清理之后重新可入队
    finally:
        await pool.delete(f"arq:job:{job_id}", f"arq:in-progress:{job_id}", f"arq:result:{job_id}")
        await pool.zrem(QUEUE_NAME, job_id)
        await pool.aclose()


# ── _expires 绑定实际传导到 Redis（stage 08 T17 fix round 2 finding 3） ──────
#
# round 1 给 ArqTaskQueue.enqueue_extraction() 加了 _expires=DISPATCH_SIGNAL_EXPIRES_
# SECONDS，round 2 finding 1 又把 dispatch_tick 自己的 redispatch 调用改成走同一个
# enqueue_extraction_signal()——但在这条 finding 之前，没有任何测试真正读过 Redis
# 里 arq:job:extract:<id> 这个键的 TTL，只是相信"参数传对了"。下面两个测试直接用
# redis_conn.ttl() 验证：两条入队路径（HTTP 路由首次入队 / dispatch_tick 每一跳的
# redispatch）落地的键都是一个远小于 arq 默认 24 小时（86400 秒）的有界值，而不是
# 两个凑巧一样、其实各自硬编码的数字。


async def test_enqueue_extraction_binds_a_short_ttl_not_arqs_24h_default(
    redis_conn: redis_asyncio.Redis,
) -> None:
    """``ArqTaskQueue.enqueue_extraction()``——HTTP 路由第一次入队那条路径——真正把

    ``_expires`` 传到了 Redis 里，不是只在 Python 参数层面"看起来传了"。断言
    ``<= 400`` 秒是留了余量的上界（真实值 ``DISPATCH_SIGNAL_EXPIRES_SECONDS`` 默认
    是 ``extraction_lease_seconds * 4``，默认配置下 360 秒），同时贴着真实常量再
    断言一遍上界，不是拍一个孤立的 400 就了事；核心是要远小于 arq 不传 ``_expires``
    时的默认值（``arq/connections.py::ArqRedis.enqueue_job`` 文档字符串："defaults
    to 24 hours plus deferring time"，约 86400 秒）——这才是这条测试真正要卡住的
    回归：以后如果有人不小心删掉了 `_expires` 那一行，TTL 会跳回 86400 附近，
    这条断言会红，而不是像 round 1 之前那样"参数漏传但测试全绿"。

    不经过 ``db_session``/``seed``——``enqueue_extraction()`` 只碰 Redis，
    ``document_id``/``tenant_id`` 是否在 Postgres 里有对应行与这条断言无关，
    直接用 ``uuid4()`` 保持测试轻量。
    """
    document_id = uuid4()
    tenant_id = uuid4()
    job_id = f"extract:{document_id}"

    pool = await create_pool(RedisSettings.from_dsn(settings.redis_url), default_queue_name=QUEUE_NAME)
    try:
        queue = ArqTaskQueue(pool)
        queued = await queue.enqueue_extraction(tenant_id=tenant_id, document_id=document_id)
        assert queued is True

        ttl = await redis_conn.ttl(f"arq:job:{job_id}")
        assert 0 < ttl <= 400
        assert ttl <= DISPATCH_SIGNAL_EXPIRES_SECONDS  # 贴着真实常量核对上界
    finally:
        await pool.delete(f"arq:job:{job_id}", f"arq:in-progress:{job_id}", f"arq:result:{job_id}")
        await pool.zrem(QUEUE_NAME, job_id)
        await pool.aclose()


async def test_dispatch_ticks_own_enqueue_path_binds_the_same_ttl(
    redis_conn: redis_asyncio.Redis,
) -> None:
    """``dispatch_tick`` 自己的 redispatch 调用不经过 ``ArqTaskQueue``——round 2

    finding 1 之后它直接调本函数下面用到的 ``enqueue_extraction_signal()``（见
    ``jianti_worker/tasks/dispatch.py``）。这里直接调同一个函数模拟 dispatch_tick
    的调用现场（不需要真的起一个 arq worker 跑 cron），确认它绑定的 TTL 与上面
    ``ArqTaskQueue.enqueue_extraction()`` 完全一致——两条路径共用同一个函数、同一个
    常量，不是"恰好算出同一个数字"的巧合，这正是 round 2 finding 1 修复要保证的
    "唯一一处决定这个值"。
    """
    document_id = uuid4()
    job_id = f"extract:{document_id}"

    pool = await create_pool(RedisSettings.from_dsn(settings.redis_url), default_queue_name=QUEUE_NAME)
    try:
        job = await enqueue_extraction_signal(pool, document_id)
        assert job is not None

        ttl = await redis_conn.ttl(f"arq:job:{job_id}")
        assert 0 < ttl <= 400
        assert ttl <= DISPATCH_SIGNAL_EXPIRES_SECONDS
    finally:
        await pool.delete(f"arq:job:{job_id}", f"arq:in-progress:{job_id}", f"arq:result:{job_id}")
        await pool.zrem(QUEUE_NAME, job_id)
        await pool.aclose()
