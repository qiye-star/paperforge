"""``jianti_adapters/queue/lease.py`` 的租约状态机：领取（claim）、断言（assert）、

续租（renew）、释放（release）。docs/rebuild/08 §2.3/2.4，stage 08 T10。

覆盖点对照任务清单：

1. 僵尸 worker 写不进去：非持有者、以及租约已过期的持有者自己，``assert_lease``
   都要抛 ``LeaseLostError``。
2. 过期租约续不了：``renew_lease`` 返回 ``False``。
3. 活租约续租成功，``lease_expires_at`` 前进到 ``now + lease_seconds``。
4. ``claim_job`` 能领到一个 queued 任务：``attempt`` 加一，租约字段落库。
5. ``claim_job`` 尊重租户并发上限。
6. ``claim_job`` 跳过被暂停的租户。
7. ``claim_job`` 的容量计数不把一个已过期租约的 processing 任务算进占用。
8. ``release_lease`` 把任务放回 queued，``attempt`` 减一（不小于 0）。
9. ``release_lease`` 在没持有租约时是安全的 no-op（返回 0，不改行）。
10. Task 9 的 CHECK 约束（``processing`` 必须同时有 ``lease_owner``/
    ``lease_expires_at``）确实在起作用——``claim_job`` 的 UPDATE 不会触发它，
    手搓一条会违反它的 UPDATE 则会被 Postgres 拒绝。

全部用 ``:now`` 绑定参数控制时钟，不依赖真实系统时间——``db_session`` fixture
本身就是 SAVEPOINT 隔离，时间旅行不需要任何额外设施。
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import update

from jianti_adapters.db.models import DocumentJob
from jianti_adapters.queue.lease import assert_lease, claim_job, release_lease, renew_lease
from jianti_core.config import settings
from jianti_core.errors import LeaseLostError
from tests.integration._helpers import assert_violates

T0 = datetime(2026, 1, 1, 12, 0, tzinfo=UTC)


# ── 1. 僵尸 worker 无法写入 ────────────────────────────────────────────


async def test_zombie_worker_cannot_write(db_session, seed) -> None:
    job = await seed.document_job(
        status="processing", lease_owner="w-old", lease_expires_at=T0 + timedelta(seconds=90)
    )

    # 非持有者：租约还没过期，但不是它的租约。
    with pytest.raises(LeaseLostError):
        await assert_lease(db_session, job.document_id, "w-other", now=T0)

    # 过期租约自己也续不了——不能靠"我就是原持有者"复活一个已经到期的租约。
    with pytest.raises(LeaseLostError):
        await assert_lease(db_session, job.document_id, "w-old", now=T0 + timedelta(seconds=91))


async def test_assert_lease_boundary_is_exclusive(db_session, seed) -> None:
    """租约比较用 ``>`` 不是 ``>=``：正好在 :now 到期的租约就是已过期。"""
    job = await seed.document_job(
        status="processing", lease_owner="w-1", lease_expires_at=T0 + timedelta(seconds=90)
    )

    # 到期前一瞬间：仍然有效。
    just_before_expiry = T0 + timedelta(seconds=89, microseconds=999999)
    attempt = await assert_lease(db_session, job.document_id, "w-1", now=just_before_expiry)
    assert attempt == job.attempt

    # 恰好到期：已失效。
    with pytest.raises(LeaseLostError):
        await assert_lease(db_session, job.document_id, "w-1", now=T0 + timedelta(seconds=90))


# ── 2/3. renew_lease ──────────────────────────────────────────────────


async def test_renew_lease_fails_on_expired_lease(db_session, seed) -> None:
    job = await seed.document_job(
        status="processing", lease_owner="w-old", lease_expires_at=T0 + timedelta(seconds=90)
    )

    ok = await renew_lease(
        db_session, job.document_id, "w-old", now=T0 + timedelta(seconds=91), lease_seconds=90
    )
    assert ok is False


async def test_renew_lease_extends_expiry_on_live_lease(db_session, seed) -> None:
    job = await seed.document_job(
        status="processing", lease_owner="w-1", lease_expires_at=T0 + timedelta(seconds=90)
    )
    renew_at = T0 + timedelta(seconds=50)

    ok = await renew_lease(db_session, job.document_id, "w-1", now=renew_at, lease_seconds=90)
    assert ok is True

    await db_session.refresh(job)
    assert job.lease_expires_at == renew_at + timedelta(seconds=90)


async def test_renew_lease_wrong_owner_is_noop(db_session, seed) -> None:
    job = await seed.document_job(
        status="processing", lease_owner="w-1", lease_expires_at=T0 + timedelta(seconds=90)
    )

    ok = await renew_lease(db_session, job.document_id, "w-other", now=T0, lease_seconds=90)
    assert ok is False

    await db_session.refresh(job)
    assert job.lease_expires_at == T0 + timedelta(seconds=90)


# ── 4/5/6/7. claim_job ────────────────────────────────────────────────


async def test_claim_job_claims_a_queued_job(db_session, seed) -> None:
    tenant = await seed.tenant()
    await seed.tenant_settings(tenant)  # 默认并发 2，未暂停
    document = await seed.document(tenant.id)
    job = await seed.document_job(document, status="queued", attempt=0)

    claimed = await claim_job(db_session, job.document_id, worker_id="w-1", now=T0)

    assert claimed is not None
    assert claimed.document_id == job.document_id
    assert claimed.tenant_id == tenant.id
    assert claimed.attempt == 1  # 0 -> 1
    assert claimed.lease_owner == "w-1"
    assert claimed.lease_expires_at == T0 + timedelta(seconds=settings.extraction_lease_seconds)

    await db_session.refresh(job)
    assert job.status == "processing"
    assert job.lease_owner == "w-1"
    assert job.lease_expires_at == T0 + timedelta(seconds=settings.extraction_lease_seconds)
    assert job.attempt == 1


async def test_claim_job_respects_tenant_capacity(db_session, seed) -> None:
    tenant = await seed.tenant()
    await seed.tenant_settings(tenant, extraction_concurrency=1)
    busy_document = await seed.document(tenant.id)
    queued_document = await seed.document(tenant.id)

    await seed.document_job(
        busy_document,
        status="processing",
        lease_owner="w-busy",
        lease_expires_at=T0 + timedelta(seconds=60),
        attempt=1,
    )
    queued_job = await seed.document_job(queued_document, status="queued", attempt=0)

    claimed = await claim_job(db_session, queued_job.document_id, worker_id="w-2", now=T0)

    assert claimed is None
    await db_session.refresh(queued_job)
    assert queued_job.status == "queued"
    assert queued_job.lease_owner is None


async def test_claim_job_skips_paused_tenant(db_session, seed) -> None:
    tenant = await seed.tenant()
    await seed.tenant_settings(tenant, extraction_paused=True)
    document = await seed.document(tenant.id)
    job = await seed.document_job(document, status="queued", attempt=0)

    claimed = await claim_job(db_session, job.document_id, worker_id="w-1", now=T0)

    assert claimed is None
    await db_session.refresh(job)
    assert job.status == "queued"


async def test_claim_job_expired_lease_does_not_consume_capacity(db_session, seed) -> None:
    tenant = await seed.tenant()
    await seed.tenant_settings(tenant, extraction_concurrency=1)
    dead_document = await seed.document(tenant.id)
    queued_document = await seed.document(tenant.id)

    # 租约已过期的 processing 任务——回收器（后续任务）迟早会把它打回 retry_wait，
    # 但在那之前，它已经不应该再占用这个租户的并发配额。
    await seed.document_job(
        dead_document,
        status="processing",
        lease_owner="w-dead",
        lease_expires_at=T0 - timedelta(seconds=1),
        attempt=3,
    )
    queued_job = await seed.document_job(queued_document, status="queued", attempt=0)

    claimed = await claim_job(db_session, queued_job.document_id, worker_id="w-2", now=T0)

    assert claimed is not None
    assert claimed.document_id == queued_job.document_id


async def test_claim_job_returns_none_for_non_queued_job(db_session, seed) -> None:
    job = await seed.document_job(
        status="processing", lease_owner="w-1", lease_expires_at=T0 + timedelta(seconds=90)
    )

    claimed = await claim_job(db_session, job.document_id, worker_id="w-2", now=T0)

    assert claimed is None


# ── 8/9. release_lease ────────────────────────────────────────────────


async def test_release_lease_requeues_and_decrements_attempt(db_session, seed) -> None:
    tenant = await seed.tenant()
    await seed.tenant_settings(tenant)
    document = await seed.document(tenant.id)
    job = await seed.document_job(document, status="queued", attempt=0)

    claimed = await claim_job(db_session, job.document_id, worker_id="w-1", now=T0)
    assert claimed is not None
    assert claimed.attempt == 1

    released = await release_lease(db_session, job.document_id, "w-1", now=T0)
    assert released == 1

    await db_session.refresh(job)
    assert job.status == "queued"
    assert job.lease_owner is None
    assert job.lease_expires_at is None
    assert job.attempt == 0  # 计划内重启不消耗教师的重试机会


async def test_release_lease_attempt_never_goes_negative(db_session, seed) -> None:
    """``attempt=0`` 时被释放（例如任务刚被领取就立刻优雅关闭，领取前 attempt 本来就是 0

    的情形不会发生——领取本身就会 +1——但防御性地确认 GREATEST 下限确实生效，不依赖
    调用方永远只在 attempt >= 1 时释放）。
    """
    job = await seed.document_job(
        status="processing", lease_owner="w-1", lease_expires_at=T0 + timedelta(seconds=90), attempt=0
    )

    released = await release_lease(db_session, job.document_id, "w-1", now=T0)
    assert released == 1

    await db_session.refresh(job)
    assert job.attempt == 0


async def test_release_lease_wrong_owner_is_noop(db_session, seed) -> None:
    job = await seed.document_job(
        status="processing", lease_owner="w-1", lease_expires_at=T0 + timedelta(seconds=90), attempt=1
    )

    released = await release_lease(db_session, job.document_id, "w-other", now=T0)

    assert released == 0
    await db_session.refresh(job)
    assert job.status == "processing"
    assert job.lease_owner == "w-1"
    assert job.attempt == 1


async def test_release_lease_non_processing_job_is_noop(db_session, seed) -> None:
    job = await seed.document_job(status="queued", attempt=0)

    released = await release_lease(db_session, job.document_id, "anything", now=T0)

    assert released == 0
    await db_session.refresh(job)
    assert job.status == "queued"


async def test_release_lease_double_release_is_safe_noop(db_session, seed) -> None:
    job = await seed.document_job(
        status="processing", lease_owner="w-1", lease_expires_at=T0 + timedelta(seconds=90), attempt=1
    )

    first = await release_lease(db_session, job.document_id, "w-1", now=T0)
    assert first == 1

    second = await release_lease(db_session, job.document_id, "w-1", now=T0)
    assert second == 0

    await db_session.refresh(job)
    assert job.status == "queued"
    assert job.attempt == 0


# ── 10. Task 9 的 CHECK 约束不会被 claim_job 违反，且确实在起作用 ────────


async def test_claim_job_never_violates_processing_has_lease_check(db_session, seed) -> None:
    tenant = await seed.tenant()
    await seed.tenant_settings(tenant)
    document = await seed.document(tenant.id)
    job = await seed.document_job(document, status="queued", attempt=0)

    # 如果 claim_job 的 UPDATE 只设置了 lease_owner/lease_expires_at 其中一个，
    # Postgres 的 CHECK 会在这一步直接抛 IntegrityError，下面的断言根本走不到。
    claimed = await claim_job(db_session, job.document_id, worker_id="w-1", now=T0)
    assert claimed is not None
    assert claimed.lease_owner is not None
    assert claimed.lease_expires_at is not None

    # 反证：手搓一条只设置 lease_owner、不设置 lease_expires_at 的 UPDATE，
    # 证明这条 CHECK 确实会拦，而不是恰好没被触发到。
    stmt = (
        update(DocumentJob)
        .where(DocumentJob.document_id == job.document_id)
        .values(status="processing", lease_owner="w-x", lease_expires_at=None)
    )
    await assert_violates(db_session, stmt, constraint="ck_document_jobs_processing_has_lease")
