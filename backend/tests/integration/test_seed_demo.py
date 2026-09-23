"""``jianti_adapters.admin.seed_demo``：开发用示例数据播种，打真实 Postgres。

真正要锁死的是这条形状：``teacher-demo`` 只属于 ``示例一中``，绝不出现在
``示例二中`` 的成员表里——这正是 05 验收清单里「跨租户访问返回 404」用的那份种子数据。
"""

from __future__ import annotations

from sqlalchemy import select

from jianti_adapters.admin.seed_demo import (
    DEMO_ROLES,
    TENANT_HOME_NAME,
    TENANT_OTHER_NAME,
    ensure_demo_account,
    ensure_demo_tenants,
)
from jianti_adapters.db.enums import MembershipRole, UserPool
from jianti_adapters.db.models.identity import TenantMember


async def test_ensure_demo_tenants_is_idempotent_by_name(seed) -> None:
    first = await ensure_demo_tenants(seed.session)
    await seed.session.flush()
    second = await ensure_demo_tenants(seed.session)

    assert first[TENANT_HOME_NAME].id == second[TENANT_HOME_NAME].id
    assert first[TENANT_OTHER_NAME].id == second[TENANT_OTHER_NAME].id
    assert first[TENANT_HOME_NAME].id != first[TENANT_OTHER_NAME].id


async def test_ops_account_gets_no_tenant_membership(seed) -> None:
    tenants = await ensure_demo_tenants(seed.session)
    ops_role = next(r for r in DEMO_ROLES if r.pool is UserPool.OPS)

    user = await ensure_demo_account(seed.session, ops_role, "sub-ops-test", tenants[TENANT_HOME_NAME])
    await seed.session.flush()

    memberships = (
        await seed.session.execute(select(TenantMember).where(TenantMember.user_id == user.id))
    ).scalars().all()
    assert memberships == []


async def test_teacher_account_belongs_only_to_home_tenant_not_the_other_one(seed) -> None:
    """这就是跨租户 404 验收要的数据形状：教师在示例一中有成员行，示例二中完全没有。"""
    tenants = await ensure_demo_tenants(seed.session)
    teacher_role = next(r for r in DEMO_ROLES if r.membership_role is MembershipRole.TEACHER)

    user = await ensure_demo_account(
        seed.session, teacher_role, "sub-teacher-test", tenants[TENANT_HOME_NAME]
    )
    await seed.session.flush()

    memberships = (
        await seed.session.execute(select(TenantMember).where(TenantMember.user_id == user.id))
    ).scalars().all()
    assert [m.tenant_id for m in memberships] == [tenants[TENANT_HOME_NAME].id]
    assert tenants[TENANT_OTHER_NAME].id not in [m.tenant_id for m in memberships]


async def test_ensure_demo_account_is_idempotent(seed) -> None:
    tenants = await ensure_demo_tenants(seed.session)
    teacher_role = next(r for r in DEMO_ROLES if r.membership_role is MembershipRole.TEACHER)

    home_tenant = tenants[TENANT_HOME_NAME]
    first = await ensure_demo_account(seed.session, teacher_role, "sub-teacher-idem", home_tenant)
    await seed.session.flush()
    second = await ensure_demo_account(seed.session, teacher_role, "sub-teacher-idem", home_tenant)
    await seed.session.flush()

    assert first.id == second.id
    memberships = (
        await seed.session.execute(select(TenantMember).where(TenantMember.user_id == first.id))
    ).scalars().all()
    assert len(memberships) == 1, "重复调用不该产生第二条 tenant_members 行"
