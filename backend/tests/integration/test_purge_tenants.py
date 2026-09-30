"""``jianti-admin purge-tenants`` 与 worker 停用短路（阶段 14 B1）。

purge 打真实 PostgreSQL（FK RESTRICT/CASCADE/SET NULL 的真实语义才有意义），时钟用传入的 ``at`` 假时钟。
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import timedelta
from typing import Any
from uuid import UUID, uuid4

import pytest
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.admin.purge_tenants import (
    PURGE_AUDIT_ACTION,
    PurgeBlockedError,
    apply_purge_plan,
    build_purge_plan,
)
from jianti_adapters.db.models import (
    AuditLog,
    Document,
    Paper,
    Question,
    Tenant,
    TenantMember,
    TenantSettings,
    User,
)
from jianti_adapters.platform.tenant_guard import (
    document_tenant_is_serving,
    grading_run_tenant_is_serving,
    tenant_is_serving,
)
from jianti_core.time import now
from jianti_core.types import PLATFORM_TENANT_ID
from jianti_worker.tasks import extraction as extraction_module
from jianti_worker.tasks import grading as grading_module
from tests.integration._grading_seed import grading_run
from tests.integration._seed import SeedFactory


async def _count(session: AsyncSession, model: Any, **where: Any) -> int:
    stmt = select(func.count()).select_from(model)
    for key, value in where.items():
        stmt = stmt.where(getattr(model, key) == value)
    return (await session.execute(stmt)).scalar_one()


async def _populated_tenant(
    seed: SeedFactory, *, deleted_days_ago: int | None, name: str = "待清理校"
) -> Tenant:
    tenant = await seed.tenant(kind="school", name=name)
    if deleted_days_ago is not None:
        tenant.deleted_at = now() - timedelta(days=deleted_days_ago)
        tenant.status = "disabled"  # type: ignore[assignment]
    await seed.tenant_settings(tenant)
    user = await seed.user()
    await seed.tenant_member(tenant, user)
    document = await seed.document(tenant.id, created_by=user.id)
    section = await seed.section(document)
    question = await seed.question(document, section, "1")
    paper = await seed.paper(tenant, title="卷")
    await seed.paper_item(paper, question, position=1)
    session = seed.session
    session.add(
        AuditLog(
            tenant_id=tenant.id, actor_pool="ops", action="tenant.create", target_type="tenant", detail={}
        )
    )
    await session.flush()
    await grading_run(session, tenant)
    return tenant


async def test_dry_run_lists_only_tenants_deleted_more_than_90_days_ago(seed: SeedFactory) -> None:
    old = await _populated_tenant(seed, deleted_days_ago=91, name="旧校")
    edge = await _populated_tenant(seed, deleted_days_ago=89, name="近校")
    live = await _populated_tenant(seed, deleted_days_ago=None, name="活校")

    plan = await build_purge_plan(seed.session, at=now())

    ids = {t.tenant_id for t in plan.tenants}
    assert old.id in ids
    assert edge.id not in ids
    assert live.id not in ids
    item = next(t for t in plan.tenants if t.tenant_id == old.id)
    assert item.row_counts["questions"] == 1
    assert item.row_counts["paper_items"] == 1
    assert item.row_counts["grading_runs"] == 1
    assert item.row_counts["tenant_members"] == 1
    assert item.total_rows > 5
    # 只读：什么都没删
    assert await _count(seed.session, Question, tenant_id=old.id) == 1


async def test_fake_clock_moves_the_cutoff(seed: SeedFactory) -> None:
    tenant = await _populated_tenant(seed, deleted_days_ago=30, name="三十天")
    assert tenant.id not in {t.tenant_id for t in (await build_purge_plan(seed.session, at=now())).tenants}
    later = now() + timedelta(days=61)
    assert tenant.id in {t.tenant_id for t in (await build_purge_plan(seed.session, at=later)).tenants}


async def test_apply_deletes_only_the_expired_tenant_in_fk_safe_order(seed: SeedFactory) -> None:
    old = await _populated_tenant(seed, deleted_days_ago=120, name="过期校")
    keep = await _populated_tenant(seed, deleted_days_ago=None, name="保留校")
    session = seed.session
    plan = await build_purge_plan(session, at=now())
    # 本库里可能已有别的过期租户；只关心我们造的这个。
    plan_only_old = type(plan)(cutoff=plan.cutoff, tenants=[t for t in plan.tenants if t.tenant_id == old.id])

    purged = await apply_purge_plan(session, plan_only_old)

    assert purged == [old.id]
    assert await session.get(Tenant, old.id) is None
    for model in (Document, Question, Paper, TenantMember, TenantSettings, AuditLog):
        assert await _count(session, model, tenant_id=old.id) == 0, model.__name__
    # 其他租户与用户原封不动
    assert await session.get(Tenant, keep.id) is not None
    assert await _count(session, Question, tenant_id=keep.id) == 1
    assert (await session.execute(select(func.count()).select_from(User))).scalar_one() >= 2
    purge_audit = (
        await session.execute(
            select(AuditLog).where(
                AuditLog.tenant_id == PLATFORM_TENANT_ID,
                AuditLog.action == PURGE_AUDIT_ACTION,
                AuditLog.target_id == str(old.id),
            )
        )
    ).scalar_one()
    assert purge_audit.detail["name"] == "过期校"


async def test_blocked_by_cross_tenant_restrict_rolls_everything_back(seed: SeedFactory) -> None:
    old = await _populated_tenant(seed, deleted_days_ago=120, name="被引用校")
    other = await seed.tenant(kind="school", name="引用方")
    victim_question = (
        await seed.session.execute(select(Question).where(Question.tenant_id == old.id))
    ).scalar_one()
    other_paper = await seed.paper(other, title="他校的卷")
    await seed.paper_item(other_paper, victim_question, position=1, tenant_id=other.id)

    session = seed.session
    plan = await build_purge_plan(session, at=now())
    plan_only_old = type(plan)(cutoff=plan.cutoff, tenants=[t for t in plan.tenants if t.tenant_id == old.id])

    with pytest.raises(PurgeBlockedError) as info:
        await apply_purge_plan(session, plan_only_old)

    assert info.value.blockers[0].tenant_id == old.id
    # 整体回滚：租户与它的行都还在。
    assert await session.get(Tenant, old.id) is not None
    assert await _count(session, Question, tenant_id=old.id) == 1
    assert await _count(session, Paper, tenant_id=old.id) == 2  # 造数里两份卷


async def test_platform_tenant_is_never_a_purge_candidate(seed: SeedFactory) -> None:
    platform = await session_get(seed.session, PLATFORM_TENANT_ID)
    if platform is not None:
        platform.deleted_at = now() - timedelta(days=500)
        await seed.session.flush()
    plan = await build_purge_plan(seed.session, at=now())
    assert PLATFORM_TENANT_ID not in {t.tenant_id for t in plan.tenants}


async def session_get(session: AsyncSession, tenant_id: UUID) -> Tenant | None:
    return await session.get(Tenant, tenant_id)


# ── worker 短路 ──────────────────────────────────────────────────────


async def test_guard_functions_follow_tenant_status_and_deleted_at(seed: SeedFactory) -> None:
    tenant = await seed.tenant(kind="school")
    document = await seed.document(tenant.id)
    run = await grading_run(seed.session, tenant)
    session = seed.session

    assert await tenant_is_serving(session, tenant.id)
    assert await document_tenant_is_serving(session, document.id)
    assert await grading_run_tenant_is_serving(session, run.run.id)

    tenant.status = "disabled"  # type: ignore[assignment]
    await session.flush()
    assert not await tenant_is_serving(session, tenant.id)
    assert not await document_tenant_is_serving(session, document.id)
    assert not await grading_run_tenant_is_serving(session, run.run.id)

    tenant.status = "active"  # type: ignore[assignment]
    tenant.deleted_at = now()
    await session.flush()
    assert not await document_tenant_is_serving(session, document.id)

    # 找不到行 → 放行，交给原有的「领不到租约」路径
    assert await document_tenant_is_serving(session, uuid4())
    assert await grading_run_tenant_is_serving(session, uuid4())


def _patched_scope(session: AsyncSession) -> Any:
    @asynccontextmanager
    async def scope() -> AsyncIterator[AsyncSession]:
        yield session

    return scope


async def test_extract_document_short_circuits_for_disabled_tenant(
    seed: SeedFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    tenant = await seed.tenant(kind="school", status="disabled")
    document = await seed.document(tenant.id)

    async def _boom(*args: Any, **kwargs: Any) -> None:
        raise AssertionError("停用租户不应领取租约")

    monkeypatch.setattr(extraction_module, "session_scope", _patched_scope(seed.session))
    monkeypatch.setattr(extraction_module, "claim_job", _boom)
    ctx = {"running": 0, "worker_id": "w1", "shutting_down": False}

    assert await extraction_module.extract_document(ctx, str(document.id)) == "tenant_disabled"
    assert ctx["running"] == 0


async def test_grade_submission_short_circuits_for_disabled_tenant(
    seed: SeedFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    tenant = await seed.tenant(kind="school", status="disabled")
    seeded = await grading_run(seed.session, tenant)

    async def _boom(*args: Any, **kwargs: Any) -> None:
        raise AssertionError("停用租户不应领取租约")

    monkeypatch.setattr(grading_module, "session_scope", _patched_scope(seed.session))
    monkeypatch.setattr(grading_module, "claim_grading_run", _boom)
    ctx = {"running": 0, "worker_id": "w1", "shutting_down": False}

    assert await grading_module.grade_submission(ctx, str(seeded.run.id)) == "tenant_disabled"
