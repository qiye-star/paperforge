"""``jianti_adapters.admin.seed_demo``：开发用示例数据播种，打真实 Postgres。

真正要锁死的是这条形状：``teacher-demo`` 只属于 ``示例一中``，绝不出现在
``示例二中`` 的成员表里——这正是 05 验收清单里「跨租户访问返回 404」用的那份种子数据。
"""

from __future__ import annotations

from sqlalchemy import select

from jianti_adapters.admin.seed_demo import (
    DEMO_ROLES,
    DEMO_STUDENT_NAME,
    DEMO_STUDENT_NO,
    TENANT_HOME_NAME,
    TENANT_OTHER_NAME,
    ensure_demo_account,
    ensure_demo_student,
    ensure_demo_tenants,
    ensure_school_mode,
)
from jianti_adapters.db.enums import MembershipRole, TeacherMode, UserPool
from jianti_adapters.db.models.billing import TenantSettings
from jianti_adapters.db.models.identity import TenantMember
from jianti_adapters.db.models.teaching import Student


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


# ── docs/plan/13 R19：demo 学校切到 school 模式 + student-demo 的学生档案 ─────────


async def test_ensure_school_mode_creates_settings_row_in_school_mode(seed) -> None:
    tenants = await ensure_demo_tenants(seed.session)
    home = tenants[TENANT_HOME_NAME]

    await ensure_school_mode(seed.session, home)
    await ensure_school_mode(seed.session, home)
    await seed.session.flush()

    rows = (
        await seed.session.execute(select(TenantSettings).where(TenantSettings.tenant_id == home.id))
    ).scalars().all()
    assert [row.teacher_mode for row in rows] == [TeacherMode.SCHOOL]


async def test_ensure_school_mode_flips_an_existing_personal_row(seed) -> None:
    tenants = await ensure_demo_tenants(seed.session)
    home = tenants[TENANT_HOME_NAME]
    await seed.tenant_settings(home, teacher_mode=TeacherMode.PERSONAL, extraction_concurrency=5)

    await ensure_school_mode(seed.session, home)
    await seed.session.flush()

    row = (
        await seed.session.execute(select(TenantSettings).where(TenantSettings.tenant_id == home.id))
    ).scalar_one()
    assert row.teacher_mode is TeacherMode.SCHOOL
    assert row.extraction_concurrency == 5, "只改 teacher_mode，不动其余设置"


async def test_ensure_demo_student_links_student_demo_idempotently(seed) -> None:
    tenants = await ensure_demo_tenants(seed.session)
    home = tenants[TENANT_HOME_NAME]
    student_role = next(r for r in DEMO_ROLES if r.membership_role is MembershipRole.STUDENT)
    user = await ensure_demo_account(seed.session, student_role, "sub-student-test", home)

    first = await ensure_demo_student(seed.session, home, user)
    second = await ensure_demo_student(seed.session, home, user)
    await seed.session.flush()

    assert first.id == second.id
    assert (first.student_no, first.name, first.user_id) == (DEMO_STUDENT_NO, DEMO_STUDENT_NAME, user.id)
    assert DEMO_STUDENT_NO == "S0001"
    assert DEMO_STUDENT_NAME == "演示学生"
    rows = (await seed.session.execute(select(Student).where(Student.tenant_id == home.id))).scalars().all()
    assert len(rows) == 1


async def test_ensure_demo_student_links_an_existing_unlinked_roster_row(seed) -> None:
    """教师先在花名册里手工建了 S0001（没关联账号），种子只补上关联，不新建第二行。"""
    tenants = await ensure_demo_tenants(seed.session)
    home = tenants[TENANT_HOME_NAME]
    student_role = next(r for r in DEMO_ROLES if r.membership_role is MembershipRole.STUDENT)
    user = await ensure_demo_account(seed.session, student_role, "sub-student-roster", home)
    roster = Student(tenant_id=home.id, student_no=DEMO_STUDENT_NO, name="花名册里的名字")
    seed.session.add(roster)
    await seed.session.flush()

    linked = await ensure_demo_student(seed.session, home, user)
    await seed.session.flush()

    assert linked.id == roster.id
    assert linked.user_id == user.id
