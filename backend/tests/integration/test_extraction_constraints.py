"""迁移 0005（docs/rebuild/08 T9）：识题管道租约/重试不变量的四条 CHECK，以及给

派发/租约回收 SQL 撑腰的四条非唯一部分索引。

CHECK 违例用 tests/integration/_helpers.py::assert_violates 在 SAVEPOINT 里触发
并回滚（同 test_constraints.py 的写法）；索引存在性用 relation_exists 在
catalog_conn（独立于测试事务的只读连接）上查 pg_catalog——索引是 DDL 事实，跟
某个测试写入的行数据无关，不需要参与会被回滚的那个事务。
"""

from __future__ import annotations

from sqlalchemy import insert

from jianti_adapters.db.models import DocumentJob, ExtractionRun, TenantSettings
from tests.integration._helpers import assert_violates, relation_exists

# ── 四条 CHECK ───────────────────────────────────────────────────────────


async def test_document_jobs_processing_without_lease_violates_check(seed) -> None:
    bundle = await seed.bundle()

    stmt = insert(DocumentJob).values(
        tenant_id=bundle.tenant.id,
        document_id=bundle.document.id,
        status="processing",
        lease_owner=None,
        lease_expires_at=None,
    )
    await assert_violates(
        seed.session, stmt, constraint="ck_document_jobs_processing_has_lease"
    )


async def test_extraction_runs_running_without_lease_violates_check(seed) -> None:
    bundle = await seed.bundle()

    stmt = insert(ExtractionRun).values(
        tenant_id=bundle.tenant.id,
        document_id=bundle.document.id,
        page_number=1,
        provider="anthropic-messages",
        model="claude",
        status="running",
        lease_owner=None,
        lease_expires_at=None,
    )
    await assert_violates(
        seed.session, stmt, constraint="ck_extraction_runs_running_has_lease"
    )


async def test_document_jobs_retry_wait_without_next_attempt_violates_check(seed) -> None:
    bundle = await seed.bundle()

    stmt = insert(DocumentJob).values(
        tenant_id=bundle.tenant.id,
        document_id=bundle.document.id,
        status="retry_wait",
        next_attempt_at=None,
    )
    await assert_violates(
        seed.session, stmt, constraint="ck_document_jobs_retry_wait_has_next_attempt"
    )


async def test_tenant_settings_extraction_concurrency_out_of_range_violates_check(seed) -> None:
    bundle = await seed.bundle()

    stmt = insert(TenantSettings).values(tenant_id=bundle.tenant.id, extraction_concurrency=0)
    await assert_violates(
        seed.session, stmt, constraint="ck_tenant_settings_extraction_concurrency_range"
    )


# ── 边界值：0 和 101 都应被拒绝，1 和 100 都应被接受 ─────────────────────


async def test_tenant_settings_extraction_concurrency_rejects_boundary_values(seed) -> None:
    bundle = await seed.bundle()

    # assert_violates 内部用 SAVEPOINT 执行后立即回滚，两次调用互不干扰，
    # 可以安全地对同一个 tenant_id 连续做两次插入尝试。
    await assert_violates(
        seed.session,
        insert(TenantSettings).values(tenant_id=bundle.tenant.id, extraction_concurrency=0),
        constraint="ck_tenant_settings_extraction_concurrency_range",
    )
    await assert_violates(
        seed.session,
        insert(TenantSettings).values(tenant_id=bundle.tenant.id, extraction_concurrency=101),
        constraint="ck_tenant_settings_extraction_concurrency_range",
    )

    # 1 和 100 是合法边界，不应报错。
    await seed.session.execute(
        insert(TenantSettings).values(tenant_id=bundle.tenant.id, extraction_concurrency=1)
    )
    await seed.session.flush()

    # Test upper boundary (100) - requires a second tenant since tenant_id is PK
    bundle2 = await seed.bundle()
    await seed.session.execute(
        insert(TenantSettings).values(tenant_id=bundle2.tenant.id, extraction_concurrency=100)
    )
    await seed.session.flush()


# ── 四条部分索引确实存在 ──────────────────────────────────────────────────


async def test_document_jobs_dispatch_index_exists(catalog_conn) -> None:
    assert await relation_exists(catalog_conn, "ix_document_jobs_dispatch")


async def test_document_jobs_active_leases_index_exists(catalog_conn) -> None:
    assert await relation_exists(catalog_conn, "ix_document_jobs_active_leases")


async def test_document_jobs_due_retry_index_exists(catalog_conn) -> None:
    assert await relation_exists(catalog_conn, "ix_document_jobs_due_retry")


async def test_extraction_runs_active_leases_index_exists(catalog_conn) -> None:
    assert await relation_exists(catalog_conn, "ix_extraction_runs_active_leases")
