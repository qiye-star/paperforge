"""阶段 14 A3：审计仓储与路由 helper（SQLite）。"""

from __future__ import annotations

from datetime import timedelta
from uuid import UUID, uuid4

from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.audit.repository import SqlAuditRepository
from jianti_adapters.auth.claims import TokenClaims
from jianti_adapters.db.models.identity import AuditLog
from jianti_api.audit import audit
from jianti_core.time import now
from jianti_core.types import PLATFORM_TENANT_ID, Role, TenantContext
from jianti_domains.audit import AuditAction, AuditEvent
from tests.api.conftest import SeededTeacher

repo = SqlAuditRepository()


async def _record(
    session: AsyncSession, tenant_id: UUID, action: AuditAction, **detail: object
) -> AuditEvent:
    return await repo.record(
        session,
        tenant_id=tenant_id,
        actor_user_id=None,
        actor_pool="ops",
        action=action,
        target_type="tenant",
        target_id="t1",
        detail=detail,
    )


async def test_record_scrubs_detail_and_returns_event(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> None:
    home = seeded_teacher.home_tenant.id
    async with session_factory() as session:
        event = await _record(session, home, AuditAction.TENANT_CREATE, name="A", password="x")  # noqa: S106
        await session.commit()
        page = await repo.list_logs(session, tenant_id=home)
    assert event.detail == {"name": "A"}
    assert page.total == 1 and page.items[0].action == "tenant.create" and page.items[0].actor_pool == "ops"


async def test_list_filters_orders_and_paginates(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> None:
    home = seeded_teacher.home_tenant.id
    async with session_factory() as session:
        e1 = await _record(session, home, AuditAction.QUOTA_UPSERT)
        e2 = await _record(session, home, AuditAction.TENANT_DISABLE)
        e3 = await _record(session, home, AuditAction.QUOTA_UPSERT)
        base = now()
        for offset, event in enumerate((e1, e2, e3)):
            await session.execute(
                update(AuditLog)
                .where(AuditLog.id == event.id)
                .values(created_at=base + timedelta(minutes=offset))
            )
        await session.commit()

        everything = await repo.list_logs(session, tenant_id=home)
        assert [e.id for e in everything.items] == [e3.id, e2.id, e1.id]  # 新的在前

        quota = await repo.list_logs(session, tenant_id=home, action=AuditAction.QUOTA_UPSERT)
        assert quota.total == 2 and [e.id for e in quota.items] == [e3.id, e1.id]

        paged = await repo.list_logs(session, tenant_id=home, limit=1, offset=1)
        assert paged.total == 3 and [e.id for e in paged.items] == [e2.id]

        recent = await repo.list_logs(session, tenant_id=home, since=base + timedelta(minutes=1))
        assert {e.id for e in recent.items} == {e2.id, e3.id} and recent.total == 2


async def test_list_is_tenant_scoped_and_none_means_all(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> None:
    home, other = seeded_teacher.home_tenant.id, seeded_teacher.other_tenant.id
    async with session_factory() as session:
        await _record(session, home, AuditAction.MEMBER_INVITE)
        await _record(session, other, AuditAction.MEMBER_DISABLE)
        await session.commit()

        assert [e.tenant_id for e in (await repo.list_logs(session, tenant_id=home)).items] == [home]
        assert [e.tenant_id for e in (await repo.list_logs(session, tenant_id=other)).items] == [other]
        assert (await repo.list_logs(session, tenant_id=uuid4())).total == 0
        assert (await repo.list_logs(session, tenant_id=None)).total == 2


async def test_audit_helper_for_tenant_context(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> None:
    home = seeded_teacher.home_tenant.id
    ctx = TenantContext(tenant_id=home, role=Role.SCHOOL_ADMIN, user_id=seeded_teacher.user.id)
    async with session_factory() as session:
        event = await audit(
            session,
            ctx,
            tenant_id=home,
            action=AuditAction.ROSTER_IMPORT,
            target_type="class",
            target_id=uuid4(),
            detail={"rows": 3, "apiKey": "x"},
        )
    assert event.actor_pool == "biz" and event.actor_user_id == seeded_teacher.user.id
    assert event.detail == {"rows": 3}


def _claims(sub: str) -> TokenClaims:
    return TokenClaims(sub=sub, iss="i", exp=2, iat=1, organization="ops")


async def test_audit_helper_for_ops_claims_resolves_user_or_none(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> None:
    async with session_factory() as session:
        known = await audit(
            session,
            _claims(seeded_teacher.user.casdoor_id),
            tenant_id=PLATFORM_TENANT_ID,
            action=AuditAction.PRESET_PUBLISH,
            target_type="preset",
        )
        unknown = await audit(
            session,
            _claims("no-such-user"),
            tenant_id=PLATFORM_TENANT_ID,
            action=AuditAction.PRESET_RETIRE,
            target_type="preset",
        )
    assert known.actor_pool == unknown.actor_pool == "ops"
    assert known.actor_user_id == seeded_teacher.user.id and unknown.actor_user_id is None


async def test_list_until_actor_filters_and_names(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> None:
    home = seeded_teacher.home_tenant.id
    actor = seeded_teacher.user.id
    async with session_factory() as session:
        events = []
        for who in (actor, None, actor):
            events.append(
                await repo.record(
                    session,
                    tenant_id=home,
                    actor_user_id=who,
                    actor_pool="biz",
                    action=AuditAction.MEMBER_INVITE,
                    target_type="user",
                    target_id=None,
                )
            )
        base = now()
        for offset, event in enumerate(events):
            await session.execute(
                update(AuditLog)
                .where(AuditLog.id == event.id)
                .values(created_at=base + timedelta(minutes=offset))
            )
        await session.commit()

        upto = await repo.list_logs(session, tenant_id=home, until=base + timedelta(minutes=1))
        assert upto.total == 2 and [e.id for e in upto.items] == [events[1].id, events[0].id]

        mine = await repo.list_logs(session, tenant_id=home, actor_user_id=actor)
        assert mine.total == 2 and [e.id for e in mine.items] == [events[2].id, events[0].id]

        both = await repo.list_logs(
            session, tenant_id=home, actor_user_id=actor, until=base + timedelta(minutes=1)
        )
        assert both.total == 1 and both.items[0].id == events[0].id

        rows, total = await repo.list_logs_with_names(
            session, tenant_id=home, limit=2, offset=1, actor_user_id=None
        )
        assert total == 3 and [r.event.id for r in rows] == [events[1].id, events[0].id]
        assert rows[0].actor_display_name is None and rows[1].actor_display_name == "示例教师"
        assert {r.tenant_name for r in rows} == {"示例一中"}
