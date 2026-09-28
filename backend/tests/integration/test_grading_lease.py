"""``jianti_adapters/queue/grading_lease.py``：批改运行的领取 / 断言 / 续租 / 释放。

docs/plan/13 R5/R7，Task 6a。

逐条镜像 08 的 ``test_lease.py`` 与 ``test_claim_concurrency.py``，只是表换成 ``grading_runs``、租户列换成
``tenant_settings.grading_*``。单事务的 SQL 正确性用 ``db_session``（SAVEPOINT 隔离、``:now`` 绑定参数控制
时钟）；真正的多连接竞争用 ``committed_engine``——理由见 ``test_claim_concurrency.py`` 模块 docstring：
同一条连接上的行锁 / 咨询锁不会互相等待，用 ``db_session`` 跑并发测试是测不出任何东西的空测试。
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

import pytest
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models import GradingRun, TenantSettings
from jianti_adapters.queue.grading_lease import (
    ClaimedGradingRun,
    assert_grading_lease,
    claim_grading_run,
    release_grading_lease,
    renew_grading_lease,
)
from jianti_core.config import settings
from jianti_core.errors import LeaseLostError
from jianti_core.time import now
from tests.integration._grading_seed import delete_teaching_rows, grading_run
from tests.integration._helpers import assert_violates

T0 = datetime(2026, 1, 1, 12, 0, tzinfo=UTC)
LEASE = timedelta(seconds=settings.grading_lease_seconds)


async def _running(
    db_session: AsyncSession, seed, *, owner: str = "w-1", expires_at: datetime = T0 + LEASE, attempt: int = 1
) -> GradingRun:
    tenant = await seed.tenant(kind="school")
    seeded = await grading_run(
        db_session, tenant, status="running", lease_owner=owner, lease_expires_at=expires_at, attempt=attempt
    )
    return seeded.run


# ── claim_grading_run ────────────────────────────────────────────────


async def test_claim_sets_running_lease_and_increments_attempt(db_session, seed) -> None:
    tenant = await seed.tenant(kind="school")
    await seed.tenant_settings(tenant)
    seeded = await grading_run(db_session, tenant)

    claimed = await claim_grading_run(db_session, run_id=seeded.run.id, worker_id="w-1", now=T0)

    assert claimed == ClaimedGradingRun(
        run_id=seeded.run.id,
        tenant_id=tenant.id,
        submission_id=seeded.submission.id,
        attempt=1,
        model_profile_id=None,
    )
    await db_session.refresh(seeded.run)
    assert seeded.run.status == "running"
    assert seeded.run.lease_owner == "w-1"
    assert seeded.run.lease_expires_at == T0 + LEASE
    assert seeded.run.attempt == 1
    assert seeded.run.updated_at == T0


async def test_claim_already_claimed_returns_none(db_session, seed) -> None:
    run = await _running(db_session, seed, owner="w-1")

    assert await claim_grading_run(db_session, run_id=run.id, worker_id="w-2", now=T0) is None

    await db_session.refresh(run)
    assert run.lease_owner == "w-1"
    assert run.attempt == 1


async def test_claim_unknown_run_returns_none(db_session) -> None:
    assert await claim_grading_run(db_session, run_id=uuid4(), worker_id="w-1", now=T0) is None


async def test_claim_skips_grading_paused_tenant(db_session, seed) -> None:
    tenant = await seed.tenant(kind="school")
    await seed.tenant_settings(tenant, grading_paused=True)
    seeded = await grading_run(db_session, tenant)

    assert await claim_grading_run(db_session, run_id=seeded.run.id, worker_id="w-1", now=T0) is None

    await db_session.refresh(seeded.run)
    assert seeded.run.status == "queued"
    assert seeded.run.attempt == 0


async def test_claim_ignores_extraction_pause(db_session, seed) -> None:
    """R6：识题熔断与批改熔断各用各的列——识题暂停不挡批改。"""
    tenant = await seed.tenant(kind="school")
    await seed.tenant_settings(tenant, extraction_paused=True)
    seeded = await grading_run(db_session, tenant)

    assert await claim_grading_run(db_session, run_id=seeded.run.id, worker_id="w-1", now=T0) is not None


async def test_claim_respects_grading_concurrency(db_session, seed) -> None:
    tenant = await seed.tenant(kind="school")
    await seed.tenant_settings(tenant, grading_concurrency=1)
    await grading_run(
        db_session,
        tenant,
        status="running",
        lease_owner="w-busy",
        lease_expires_at=T0 + timedelta(seconds=60),
        attempt=1,
    )
    queued = await grading_run(db_session, tenant)

    assert await claim_grading_run(db_session, run_id=queued.run.id, worker_id="w-2", now=T0) is None

    await db_session.refresh(queued.run)
    assert queued.run.status == "queued"
    assert queued.run.lease_owner is None


async def test_claim_uses_default_concurrency_without_settings_row(db_session, seed) -> None:
    """没有 ``tenant_settings`` 行 → ``settings.grading_default_concurrency``（4）。"""
    tenant = await seed.tenant(kind="school")
    for index in range(settings.grading_default_concurrency):
        await grading_run(
            db_session,
            tenant,
            status="running",
            lease_owner=f"w-{index}",
            lease_expires_at=T0 + LEASE,
            attempt=1,
        )
    queued = await grading_run(db_session, tenant)

    assert await claim_grading_run(db_session, run_id=queued.run.id, worker_id="w-x", now=T0) is None


async def test_claim_expired_lease_does_not_consume_capacity(db_session, seed) -> None:
    tenant = await seed.tenant(kind="school")
    await seed.tenant_settings(tenant, grading_concurrency=1)
    # 恰好在 :now 到期的也算过期（``>`` 不是 ``>=``）。
    await grading_run(
        db_session, tenant, status="running", lease_owner="w-dead", lease_expires_at=T0, attempt=2
    )
    queued = await grading_run(db_session, tenant)

    claimed = await claim_grading_run(db_session, run_id=queued.run.id, worker_id="w-2", now=T0)

    assert claimed is not None
    assert claimed.run_id == queued.run.id


async def test_claim_capacity_is_per_tenant(db_session, seed) -> None:
    busy_tenant = await seed.tenant(kind="school")
    await seed.tenant_settings(busy_tenant, grading_concurrency=1)
    await grading_run(
        db_session,
        busy_tenant,
        status="running",
        lease_owner="w-busy",
        lease_expires_at=T0 + LEASE,
        attempt=1,
    )
    other_tenant = await seed.tenant(kind="school")
    await seed.tenant_settings(other_tenant, grading_concurrency=1)
    queued = await grading_run(db_session, other_tenant)

    assert await claim_grading_run(db_session, run_id=queued.run.id, worker_id="w-2", now=T0) is not None


async def test_claim_only_takes_queued_runs(db_session, seed) -> None:
    tenant = await seed.tenant(kind="school")
    waiting = await grading_run(db_session, tenant, status="retry_wait", next_attempt_at=T0, attempt=1)
    failed = await grading_run(db_session, tenant, status="failed", attempt=5)

    assert await claim_grading_run(db_session, run_id=waiting.run.id, worker_id="w-1", now=T0) is None
    assert await claim_grading_run(db_session, run_id=failed.run.id, worker_id="w-1", now=T0) is None


# ── assert_grading_lease ─────────────────────────────────────────────


async def test_zombie_worker_cannot_write(db_session, seed) -> None:
    run = await _running(db_session, seed, owner="w-old")

    with pytest.raises(LeaseLostError):
        await assert_grading_lease(db_session, run_id=run.id, worker_id="w-other", now=T0)
    # 过期之后原持有者自己也不行——租约不能靠「我就是原主」复活。
    with pytest.raises(LeaseLostError):
        await assert_grading_lease(
            db_session, run_id=run.id, worker_id="w-old", now=T0 + LEASE + timedelta(seconds=1)
        )


async def test_assert_lease_boundary_is_exclusive(db_session, seed) -> None:
    run = await _running(db_session, seed, owner="w-1", expires_at=T0 + LEASE)

    await assert_grading_lease(
        db_session, run_id=run.id, worker_id="w-1", now=T0 + LEASE - timedelta(microseconds=1)
    )
    with pytest.raises(LeaseLostError):
        await assert_grading_lease(db_session, run_id=run.id, worker_id="w-1", now=T0 + LEASE)


async def test_assert_lease_on_non_running_run_is_lost(db_session, seed) -> None:
    tenant = await seed.tenant(kind="school")
    seeded = await grading_run(db_session, tenant, status="queued")

    with pytest.raises(LeaseLostError):
        await assert_grading_lease(db_session, run_id=seeded.run.id, worker_id="w-1", now=T0)


# ── renew_grading_lease ──────────────────────────────────────────────


async def test_renew_extends_live_lease_from_now(db_session, seed) -> None:
    run = await _running(db_session, seed, owner="w-1", expires_at=T0 + LEASE)
    renew_at = T0 + timedelta(seconds=30)

    assert await renew_grading_lease(db_session, run_id=run.id, worker_id="w-1", now=renew_at) is True

    await db_session.refresh(run)
    assert run.lease_expires_at == renew_at + LEASE
    assert run.updated_at == renew_at


async def test_renew_fails_on_expired_lease_and_boundary(db_session, seed) -> None:
    run = await _running(db_session, seed, owner="w-1", expires_at=T0 + LEASE)

    assert await renew_grading_lease(db_session, run_id=run.id, worker_id="w-1", now=T0 + LEASE) is False

    await db_session.refresh(run)
    assert run.lease_expires_at == T0 + LEASE


async def test_renew_wrong_owner_is_noop(db_session, seed) -> None:
    run = await _running(db_session, seed, owner="w-1", expires_at=T0 + LEASE)

    assert await renew_grading_lease(db_session, run_id=run.id, worker_id="w-other", now=T0) is False

    await db_session.refresh(run)
    assert run.lease_expires_at == T0 + LEASE


# ── release_grading_lease ────────────────────────────────────────────


async def test_release_requeues_and_decrements_attempt(db_session, seed) -> None:
    run = await _running(db_session, seed, owner="w-1", attempt=3)
    released_at = T0 + timedelta(seconds=5)

    assert await release_grading_lease(db_session, run_id=run.id, worker_id="w-1", now=released_at) is True

    await db_session.refresh(run)
    assert run.status == "queued"
    assert run.attempt == 2
    assert run.lease_owner is None
    assert run.lease_expires_at is None
    assert run.updated_at == released_at


async def test_release_attempt_never_goes_negative(db_session, seed) -> None:
    run = await _running(db_session, seed, owner="w-1", attempt=0)

    await release_grading_lease(db_session, run_id=run.id, worker_id="w-1", now=T0)

    await db_session.refresh(run)
    assert run.attempt == 0


async def test_double_release_is_harmless(db_session, seed) -> None:
    run = await _running(db_session, seed, owner="w-1", attempt=2)

    assert await release_grading_lease(db_session, run_id=run.id, worker_id="w-1", now=T0) is True
    assert await release_grading_lease(db_session, run_id=run.id, worker_id="w-1", now=T0) is False

    await db_session.refresh(run)
    assert run.status == "queued"
    assert run.attempt == 1  # 只减了一次


async def test_release_by_non_owner_is_noop(db_session, seed) -> None:
    run = await _running(db_session, seed, owner="w-1", attempt=2)

    assert await release_grading_lease(db_session, run_id=run.id, worker_id="w-other", now=T0) is False

    await db_session.refresh(run)
    assert run.status == "running"
    assert run.lease_owner == "w-1"
    assert run.attempt == 2


# ── CHECK running_has_lease 与 claim 相容 ─────────────────────────────


async def test_running_without_lease_violates_check(db_session, seed) -> None:
    run = await _running(db_session, seed)

    await assert_violates(
        db_session,
        update(GradingRun).where(GradingRun.id == run.id).values(lease_owner=None),
        constraint="ck_grading_runs_running_has_lease",
    )


# ── 真实多连接竞争（committed_engine）───────────────────────────────


async def _committed_runs(committed_engine, tenant, count: int) -> list[UUID]:
    run_ids: list[UUID] = []
    async with AsyncSession(committed_engine, expire_on_commit=False) as session, session.begin():
        for _ in range(count):
            seeded = await grading_run(session, tenant)
            run_ids.append(seeded.run.id)
    return run_ids


async def test_concurrent_claims_on_same_run_only_one_wins(committed_engine, committed_tenant) -> None:
    """5 个 worker、5 条独立连接、``asyncio.Barrier`` 同时发起，抢同一条运行——只有一个成功。"""
    tenant = await committed_tenant.tenant(kind="school")
    try:
        async with AsyncSession(committed_engine) as session, session.begin():
            await session.execute(
                update(TenantSettings)
                .where(TenantSettings.tenant_id == tenant.id)
                .values(grading_concurrency=5)
            )
        (run_id,) = await _committed_runs(committed_engine, tenant, 1)
        barrier = asyncio.Barrier(5)

        async def worker(index: int) -> UUID | None:
            async with AsyncSession(committed_engine) as session, session.begin():
                await barrier.wait()
                claimed = await claim_grading_run(session, run_id=run_id, worker_id=f"w{index}", now=now())
            return claimed.run_id if claimed is not None else None

        results = await asyncio.gather(*(worker(i) for i in range(5)))

        assert [r for r in results if r is not None] == [run_id]
    finally:
        async with committed_engine.connect() as connection:
            await connection.execution_options(isolation_level="AUTOCOMMIT")
            await delete_teaching_rows(connection, [tenant.id])


async def test_concurrent_claims_respect_grading_concurrency(committed_engine, committed_tenant) -> None:
    """5 条**不同**的运行、同一租户、并发上限 3——只有咨询锁能把「还剩几个名额」串行化（见 08 同名测试）。"""
    tenant = await committed_tenant.tenant(kind="school")
    try:
        async with AsyncSession(committed_engine) as session, session.begin():
            await session.execute(
                update(TenantSettings)
                .where(TenantSettings.tenant_id == tenant.id)
                .values(grading_concurrency=3)
            )
        run_ids = await _committed_runs(committed_engine, tenant, 5)
        barrier = asyncio.Barrier(5)

        async def worker(index: int) -> UUID | None:
            async with AsyncSession(committed_engine) as session, session.begin():
                await barrier.wait()
                claimed = await claim_grading_run(
                    session, run_id=run_ids[index], worker_id=f"w{index}", now=now()
                )
            return claimed.run_id if claimed is not None else None

        results = await asyncio.gather(*(worker(i) for i in range(5)))
        claimed = [r for r in results if r is not None]

        assert len(claimed) == len(set(claimed))
        assert len(claimed) == 3, "咨询锁没有按租户串行化容量判断"
    finally:
        async with committed_engine.connect() as connection:
            await connection.execution_options(isolation_level="AUTOCOMMIT")
            await delete_teaching_rows(connection, [tenant.id])


async def test_grading_claim_lock_does_not_block_extraction_claim_lock(
    committed_engine, committed_tenant
) -> None:
    """批改的咨询锁键与识题的不同：同一租户一边在批改 claim 的事务里持锁，识题 claim 不必等它。"""
    from jianti_adapters.queue.lease import claim_job

    tenant = await committed_tenant.tenant(kind="school")
    document_id = await committed_tenant.queued_job(tenant)
    try:
        (run_id,) = await _committed_runs(committed_engine, tenant, 1)
        async with AsyncSession(committed_engine) as holder, holder.begin():
            assert await claim_grading_run(holder, run_id=run_id, worker_id="w-g", now=now()) is not None
            # holder 的事务没结束，批改咨询锁仍在；识题 claim 若共用同一把锁会卡到超时。
            async with AsyncSession(committed_engine) as other, other.begin():
                claimed_job = await asyncio.wait_for(
                    claim_job(other, document_id, worker_id="w-e", now=now()), timeout=5
                )
            assert claimed_job is not None
    finally:
        async with committed_engine.connect() as connection:
            await connection.execution_options(isolation_level="AUTOCOMMIT")
            await delete_teaching_rows(connection, [tenant.id])


async def test_concurrent_claims_across_tenants_do_not_block_each_other(
    committed_engine, committed_tenant
) -> None:
    """审查 Minor 3：两个租户各设上限 1，同时领取各自的一条运行——咨询锁与容量都按租户算，两个都成功。"""
    tenants = [await committed_tenant.tenant(kind="school") for _ in range(2)]
    tenant_ids = [tenant.id for tenant in tenants]
    try:
        async with AsyncSession(committed_engine) as session, session.begin():
            await session.execute(
                update(TenantSettings)
                .where(TenantSettings.tenant_id.in_(tenant_ids))
                .values(grading_concurrency=1)
            )
        run_ids = [(await _committed_runs(committed_engine, tenant, 1))[0] for tenant in tenants]
        barrier = asyncio.Barrier(2)

        async def worker(index: int) -> UUID | None:
            async with AsyncSession(committed_engine) as session, session.begin():
                await barrier.wait()
                claimed = await claim_grading_run(
                    session, run_id=run_ids[index], worker_id=f"w{index}", now=now()
                )
            return claimed.run_id if claimed is not None else None

        results = await asyncio.wait_for(asyncio.gather(*(worker(i) for i in range(2))), timeout=10)

        assert sorted(r for r in results if r is not None) == sorted(run_ids)
    finally:
        async with committed_engine.connect() as connection:
            await connection.execution_options(isolation_level="AUTOCOMMIT")
            await delete_teaching_rows(connection, tenant_ids)
