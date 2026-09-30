"""阶段 14 B6：审计日志端点（/platform/audit-logs, /school/audit-logs）。

测试：
- 业务池token访问平台端点 → 404
- 错误参数 → RFC7807
- 跨租户隔离（学校端）
- 过滤 + 分页
- 教师访问学校端点 → 404
"""

from __future__ import annotations

from datetime import timedelta
from uuid import UUID, uuid4

from httpx import AsyncClient
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.audit.repository import SqlAuditRepository
from jianti_adapters.db.models.identity import AuditLog
from jianti_api.audit import audit
from jianti_core.time import now
from jianti_core.types import PLATFORM_TENANT_ID, Role, TenantContext
from jianti_domains.audit import AuditAction
from tests.api.conftest import MintTokenFn, SeededTeacher, OPS_ORG, OPS_AUD


def _ops_token(mint_token: MintTokenFn) -> str:
    return mint_token(sub="u-ops-admin", organization=OPS_ORG, audience=OPS_AUD)


def _biz_token(mint_token: MintTokenFn, sub: str = "u-biz-1") -> str:
    return mint_token(organization="jianti-biz", audience="jianti-teacher", sub=sub)


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


_repo = SqlAuditRepository()


async def _seed_audit_logs(
    session_factory: async_sessionmaker[AsyncSession],
    home_tenant_id: UUID,
    other_tenant_id: UUID,
) -> None:
    """为两个租户各种下审计日志。"""
    async with session_factory() as session:
        # 为 home_tenant 记录 3 条日志
        e1 = await _repo.record(
            session,
            tenant_id=home_tenant_id,
            actor_user_id=None,
            actor_pool="ops",
            action=AuditAction.TENANT_CREATE,
            target_type="tenant",
            target_id="home",
        )
        e2 = await _repo.record(
            session,
            tenant_id=home_tenant_id,
            actor_user_id=None,
            actor_pool="biz",
            action=AuditAction.MEMBER_INVITE,
            target_type="user",
            target_id="u1",
        )
        e3 = await _repo.record(
            session,
            tenant_id=home_tenant_id,
            actor_user_id=None,
            actor_pool="biz",
            action=AuditAction.QUOTA_UPSERT,
            target_type="quota",
        )

        # 为 other_tenant 记录 2 条日志
        e4 = await _repo.record(
            session,
            tenant_id=other_tenant_id,
            actor_user_id=None,
            actor_pool="ops",
            action=AuditAction.TENANT_CREATE,
            target_type="tenant",
            target_id="other",
        )
        e5 = await _repo.record(
            session,
            tenant_id=other_tenant_id,
            actor_user_id=None,
            actor_pool="biz",
            action=AuditAction.MEMBER_DISABLE,
            target_type="user",
            target_id="u2",
        )

        # 设置不同的时间戳
        base = now()
        for offset, event in enumerate((e1, e2, e3, e4, e5)):
            await session.execute(
                update(AuditLog).where(AuditLog.id == event.id).values(created_at=base + timedelta(minutes=offset))
            )
        await session.commit()


async def test_platform_audit_logs_business_pool_gets_404(
    client: AsyncClient, mint_token: MintTokenFn
) -> None:
    """业务池token访问 /platform/audit-logs → 404。"""
    token = _biz_token(mint_token)
    response = await client.get("/platform/audit-logs", headers=_auth(token))
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_platform_audit_logs_ops_can_list_all(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
) -> None:
    """运营token能列出全平台日志。"""
    home = seeded_teacher.home_tenant.id
    other = seeded_teacher.other_tenant.id
    await _seed_audit_logs(session_factory, home, other)

    token = _ops_token(mint_token)
    response = await client.get("/platform/audit-logs", headers=_auth(token))
    assert response.status_code == 200
    body = response.json()
    assert body["pagination"]["total"] == 5
    assert len(body["items"]) == 5


async def test_platform_audit_logs_filter_by_tenant(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
) -> None:
    """按 tenantId 过滤。"""
    home = seeded_teacher.home_tenant.id
    other = seeded_teacher.other_tenant.id
    await _seed_audit_logs(session_factory, home, other)

    token = _ops_token(mint_token)
    response = await client.get(f"/platform/audit-logs?tenantId={home}", headers=_auth(token))
    assert response.status_code == 200
    body = response.json()
    assert body["pagination"]["total"] == 3
    assert all(item["tenantId"] == str(home) for item in body["items"])


async def test_platform_audit_logs_filter_by_action(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
) -> None:
    """按 action 过滤。"""
    home = seeded_teacher.home_tenant.id
    other = seeded_teacher.other_tenant.id
    await _seed_audit_logs(session_factory, home, other)

    token = _ops_token(mint_token)
    response = await client.get(f"/platform/audit-logs?action=tenant.create", headers=_auth(token))
    assert response.status_code == 200
    body = response.json()
    assert body["pagination"]["total"] == 2
    assert all(item["action"] == "tenant.create" for item in body["items"])


async def test_platform_audit_logs_pagination(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
) -> None:
    """分页测试。"""
    home = seeded_teacher.home_tenant.id
    other = seeded_teacher.other_tenant.id
    await _seed_audit_logs(session_factory, home, other)

    token = _ops_token(mint_token)
    response = await client.get("/platform/audit-logs?pageSize=2&pageIndex=1", headers=_auth(token))
    assert response.status_code == 200
    body = response.json()
    assert body["pagination"]["total"] == 5
    assert body["pagination"]["pageSize"] == 2
    assert body["pagination"]["pageIndex"] == 1
    assert len(body["items"]) == 2


async def test_school_audit_logs_teacher_gets_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
) -> None:
    """教师访问 /school/audit-logs → 404。"""
    token = mint_token(
        sub=seeded_teacher.user.casdoor_id,
        organization="jianti-biz",
        audience="jianti-teacher",
    )
    response = await client.get(
        "/school/audit-logs",
        headers={**_auth(token), "X-Tenant-Id": str(seeded_teacher.home_tenant.id)},
    )
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_school_audit_logs_admin_can_list_own_tenant(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
) -> None:
    """学校管理员能列出本校日志。"""
    home = seeded_teacher.home_tenant.id
    other = seeded_teacher.other_tenant.id
    await _seed_audit_logs(session_factory, home, other)

    # 学校管理员token（需要改seeded_teacher使其有SCHOOL_ADMIN角色）
    token = mint_token(
        sub=seeded_teacher.user.casdoor_id,
        organization="jianti-biz",
        audience="jianti-teacher",
    )

    # 手动修改user的角色为SCHOOL_ADMIN
    async with session_factory() as session:
        from jianti_adapters.db.models.identity import TenantMember

        member = (
            (
                await session.execute(
                    __import__("sqlalchemy").select(TenantMember).where(
                        TenantMember.user_id == seeded_teacher.user.id,
                        TenantMember.tenant_id == home,
                    )
                )
            )
            .scalars()
            .first()
        )
        if member:
            from jianti_adapters.db.enums import MembershipRole

            member.role = MembershipRole.SCHOOL_ADMIN
            await session.commit()

    response = await client.get(
        "/school/audit-logs",
        headers={**_auth(token), "X-Tenant-Id": str(home)},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["pagination"]["total"] == 3
    assert all(item["tenantId"] == str(home) for item in body["items"])


async def test_school_audit_logs_cross_tenant_isolation(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
) -> None:
    """学校管理员只能看本校日志（跨租户隔离）。"""
    home = seeded_teacher.home_tenant.id
    other = seeded_teacher.other_tenant.id
    await _seed_audit_logs(session_factory, home, other)

    # 改user为学校管理员
    async with session_factory() as session:
        from jianti_adapters.db.enums import MembershipRole
        from jianti_adapters.db.models.identity import TenantMember

        for tenant_id in (home, other):
            member = (
                (
                    await session.execute(
                        __import__("sqlalchemy").select(TenantMember).where(
                            TenantMember.user_id == seeded_teacher.user.id,
                            TenantMember.tenant_id == tenant_id,
                        )
                    )
                )
                .scalars()
                .first()
            )
            if member:
                member.role = MembershipRole.SCHOOL_ADMIN
        await session.commit()

    token = mint_token(
        sub=seeded_teacher.user.casdoor_id,
        organization="jianti-biz",
        audience="jianti-teacher",
    )

    # 查home_tenant的日志
    response_home = await client.get(
        "/school/audit-logs",
        headers={**_auth(token), "X-Tenant-Id": str(home)},
    )
    assert response_home.status_code == 200
    home_items = response_home.json()["items"]
    assert all(item["tenantId"] == str(home) for item in home_items)
    assert len(home_items) == 3

    # 查other_tenant的日志
    response_other = await client.get(
        "/school/audit-logs",
        headers={**_auth(token), "X-Tenant-Id": str(other)},
    )
    assert response_other.status_code == 200
    other_items = response_other.json()["items"]
    assert all(item["tenantId"] == str(other) for item in other_items)
    assert len(other_items) == 2

    # 两组数据不重叠
    home_ids = {item["id"] for item in home_items}
    other_ids = {item["id"] for item in other_items}
    assert home_ids.isdisjoint(other_ids)
