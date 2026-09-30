"""阶段 14 R1：重置密码（``/platform/users/{id}/reset-password``、``/school/members/{id}/...``、
``/school/students/{id}/...``）。SQLite 内存库 + ``FakeCasdoorAdmin``。
"""

from __future__ import annotations

from collections.abc import Iterator
from uuid import uuid4

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.auth.casdoor_admin import FakeCasdoorAdmin, UnconfiguredCasdoorAdmin
from jianti_adapters.db.enums import MembershipRole, MembershipStatus, UserPool, UserStatus
from jianti_adapters.db.models.identity import AuditLog, Tenant, TenantMember, User
from jianti_adapters.db.models.teaching import Student
from jianti_api.deps import get_casdoor_admin
from jianti_api.main import app
from jianti_core.errors import CasdoorAdminError
from jianti_core.types import PLATFORM_TENANT_ID
from tests.api.conftest import BIZ_ORG, OPS_AUD, OPS_ORG, MintTokenFn, SeededStudent, SeededTeacher

SessionFactory = async_sessionmaker[AsyncSession]

OPS_SUB = "u-ops-reset"


@pytest.fixture
def fake_casdoor() -> Iterator[FakeCasdoorAdmin]:
    fake = FakeCasdoorAdmin()
    app.dependency_overrides[get_casdoor_admin] = lambda: fake
    yield fake
    app.dependency_overrides.pop(get_casdoor_admin, None)


def _h(mint_token: MintTokenFn, user: User) -> dict[str, str]:
    return {"Authorization": f"Bearer {mint_token(sub=user.casdoor_id)}"}


def _ops(mint_token: MintTokenFn) -> dict[str, str]:
    token = mint_token(sub=OPS_SUB, organization=OPS_ORG, audience=OPS_AUD)
    return {"Authorization": f"Bearer {token}"}


async def _add_ops_user(factory: SessionFactory, sub: str = OPS_SUB) -> User:
    async with factory() as session:
        user = User(
            casdoor_id=sub,
            email=f"{sub}@example.com",
            display_name="运营",
            pool=UserPool.OPS,
            status=UserStatus.ACTIVE,
        )
        session.add(user)
        await session.commit()
        return user


async def _add_member(
    factory: SessionFactory,
    tenant: Tenant,
    key: str,
    role: MembershipRole = MembershipRole.TEACHER,
    status: MembershipStatus = MembershipStatus.ACTIVE,
) -> User:
    async with factory() as session:
        user = User(
            casdoor_id=f"u-{key}",
            email=f"{key}@example.com",
            display_name=f"名-{key}",
            pool=UserPool.BIZ,
            status=UserStatus.ACTIVE,
        )
        session.add(user)
        await session.flush()
        session.add(TenantMember(tenant_id=tenant.id, user_id=user.id, role=role, status=status))
        await session.commit()
        return user


def _register(fake: FakeCasdoorAdmin, user: User, *, org: str = BIZ_ORG) -> str:
    """让 Fake 里有这个本地用户的账号（``id`` 对上 ``users.casdoor_id``），返回 Casdoor 用户名。"""
    username = f"cd-{user.casdoor_id}"
    fake.users[(org, username)] = {
        "id": user.casdoor_id,
        "email": user.email,
        "display_name": user.display_name,
        "forbidden": False,
    }
    return username


async def _audit_rows(factory: SessionFactory) -> list[AuditLog]:
    async with factory() as session:
        return list((await session.execute(select(AuditLog))).scalars().all())


def _assert_reset_ok(response, fake: FakeCasdoorAdmin, org: str, username: str, user: User) -> str:  # type: ignore[no-untyped-def]
    assert response.status_code == 200, response.text
    body = response.json()
    assert set(body) == {"userId", "initialPassword"}
    assert body["userId"] == str(user.id)
    password = body["initialPassword"]
    assert len(password) == 16
    assert response.headers["cache-control"] == "no-store"
    assert fake.users[(org, username)]["password"] == password
    assert fake.calls_named("set_password")[-1]["organization"] == org
    return password


# ── 运营 ──────────────────────────────────────────────────────────────


async def test_ops_resets_biz_user_and_records_audit_without_password(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    ops = await _add_ops_user(session_factory)
    username = _register(fake_casdoor, seeded_teacher.user)
    response = await client.post(
        f"/platform/users/{seeded_teacher.user.id}/reset-password", headers=_ops(mint_token)
    )
    password = _assert_reset_ok(response, fake_casdoor, BIZ_ORG, username, seeded_teacher.user)

    rows = await _audit_rows(session_factory)
    assert [r.action for r in rows] == ["user.reset_password"]
    row = rows[0]
    assert row.tenant_id == seeded_teacher.home_tenant.id
    assert row.actor_pool == "ops" and row.actor_user_id == ops.id
    assert row.target_type == "user" and row.target_id == str(seeded_teacher.user.id)
    assert password not in repr(row.detail)


async def test_ops_resets_ops_pool_user_in_ops_org_with_platform_tenant(
    client: AsyncClient,
    mint_token: MintTokenFn,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    await _add_ops_user(session_factory)
    other = await _add_ops_user(session_factory, "u-ops-other")
    username = _register(fake_casdoor, other, org=OPS_ORG)
    response = await client.post(f"/platform/users/{other.id}/reset-password", headers=_ops(mint_token))
    _assert_reset_ok(response, fake_casdoor, OPS_ORG, username, other)
    rows = await _audit_rows(session_factory)
    assert rows[0].tenant_id == PLATFORM_TENANT_ID


async def test_ops_cannot_reset_self(
    client: AsyncClient,
    mint_token: MintTokenFn,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    me = await _add_ops_user(session_factory)
    _register(fake_casdoor, me, org=OPS_ORG)
    response = await client.post(f"/platform/users/{me.id}/reset-password", headers=_ops(mint_token))
    assert response.status_code == 409
    assert response.json()["code"] == "cannot_reset_self"
    assert fake_casdoor.calls_named("set_password") == []
    assert await _audit_rows(session_factory) == []


async def test_platform_unknown_user_is_404_and_business_token_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    await _add_ops_user(session_factory)
    response = await client.post(f"/platform/users/{uuid4()}/reset-password", headers=_ops(mint_token))
    assert response.status_code == 404
    biz = {"Authorization": f"Bearer {mint_token(organization=BIZ_ORG, audience='jianti-teacher')}"}
    response = await client.post(f"/platform/users/{uuid4()}/reset-password", headers=biz)
    assert response.status_code == 404 and response.json()["code"] == "not_found"


async def test_user_missing_in_casdoor_is_422_user_not_resettable(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    await _add_ops_user(session_factory)
    response = await client.post(
        f"/platform/users/{seeded_teacher.user.id}/reset-password", headers=_ops(mint_token)
    )
    assert response.status_code == 422
    assert response.json()["code"] == "user_not_resettable"
    assert fake_casdoor.calls_named("set_password") == []
    assert await _audit_rows(session_factory) == []


async def test_email_fallback_when_id_lookup_misses(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: SessionFactory,
) -> None:
    class NoIdLookup(FakeCasdoorAdmin):
        async def find_user_by_id(self, organization: str, casdoor_id: str):  # type: ignore[no-untyped-def]
            return None

    fake = NoIdLookup()
    app.dependency_overrides[get_casdoor_admin] = lambda: fake
    try:
        await _add_ops_user(session_factory)
        username = _register(fake, seeded_teacher.user)
        response = await client.post(
            f"/platform/users/{seeded_teacher.user.id}/reset-password", headers=_ops(mint_token)
        )
        _assert_reset_ok(response, fake, BIZ_ORG, username, seeded_teacher.user)
        # 同邮箱但 id 不一致的账号绝不能被改。
        fake.users[(BIZ_ORG, username)]["id"] = "someone-else"
        fake.users[(BIZ_ORG, username)].pop("password")
        again = await client.post(
            f"/platform/users/{seeded_teacher.user.id}/reset-password", headers=_ops(mint_token)
        )
        assert again.status_code == 422 and again.json()["code"] == "user_not_resettable"
        assert "password" not in fake.users[(BIZ_ORG, username)]
    finally:
        app.dependency_overrides.pop(get_casdoor_admin, None)


async def test_unconfigured_casdoor_is_503_and_writes_nothing(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: SessionFactory,
) -> None:
    await _add_ops_user(session_factory)
    app.dependency_overrides[get_casdoor_admin] = lambda: UnconfiguredCasdoorAdmin()
    try:
        response = await client.post(
            f"/platform/users/{seeded_teacher.user.id}/reset-password", headers=_ops(mint_token)
        )
    finally:
        app.dependency_overrides.pop(get_casdoor_admin, None)
    assert response.status_code == 503
    assert response.json()["code"] == "casdoor_admin_unavailable"
    assert await _audit_rows(session_factory) == []


async def test_casdoor_failure_is_502_and_writes_nothing(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    await _add_ops_user(session_factory)
    _register(fake_casdoor, seeded_teacher.user)
    fake_casdoor.fail_with = CasdoorAdminError(reason="upstream_error")
    response = await client.post(
        f"/platform/users/{seeded_teacher.user.id}/reset-password", headers=_ops(mint_token)
    )
    assert response.status_code == 502
    assert response.json()["code"] == "casdoor_admin_failed"
    assert await _audit_rows(session_factory) == []


# ── 学校管理员：本校教师 ───────────────────────────────────────────────


async def test_school_admin_resets_teacher_including_disabled_member(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    disabled = await _add_member(
        session_factory, seeded_teacher.home_tenant, "t-off", status=MembershipStatus.DISABLED
    )
    for user in (seeded_teacher.user, disabled):
        username = _register(fake_casdoor, user)
        response = await client.post(
            f"/school/members/{user.id}/reset-password", headers=_h(mint_token, seeded_school_admin)
        )
        password = _assert_reset_ok(response, fake_casdoor, BIZ_ORG, username, user)
        assert password  # 每次都是新的一次性密码
    rows = await _audit_rows(session_factory)
    assert sorted(r.action for r in rows) == ["user.reset_password"] * 2
    assert all(r.tenant_id == seeded_teacher.home_tenant.id and r.actor_pool == "biz" for r in rows)
    assert all(r.actor_user_id == seeded_school_admin.id for r in rows)
    assert not any(
        fake_casdoor.users[k].get("password", "") in repr(r.detail) for r in rows for k in fake_casdoor.users
    )


async def test_school_admin_cannot_reset_school_admins_or_self_or_other_tenant(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    admin_h = _h(mint_token, seeded_school_admin)
    other_admin = await _add_member(
        session_factory, seeded_teacher.home_tenant, "sa-2", role=MembershipRole.SCHOOL_ADMIN
    )
    foreign = await _add_member(session_factory, seeded_teacher.other_tenant, "t-foreign")
    for user in (seeded_school_admin, other_admin, foreign):
        _register(fake_casdoor, user)

    me = await client.post(f"/school/members/{seeded_school_admin.id}/reset-password", headers=admin_h)
    assert me.status_code == 409 and me.json()["code"] == "cannot_reset_self"
    for user in (other_admin, foreign):
        response = await client.post(f"/school/members/{user.id}/reset-password", headers=admin_h)
        assert response.status_code == 404, response.text
        assert response.json()["code"] == "not_found"
    missing = await client.post(f"/school/members/{uuid4()}/reset-password", headers=admin_h)
    assert missing.status_code == 404
    assert fake_casdoor.calls_named("set_password") == []
    assert await _audit_rows(session_factory) == []


async def test_teacher_and_student_get_404_on_member_reset(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    fake_casdoor: FakeCasdoorAdmin,
) -> None:
    for headers in (_h(mint_token, seeded_teacher.user), _h(mint_token, seeded_student.user)):
        response = await client.post(f"/school/members/{uuid4()}/reset-password", headers=headers)
        assert response.status_code == 404 and response.json()["code"] == "not_found"


async def test_member_reset_unconfigured_is_503_and_writes_nothing(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
    session_factory: SessionFactory,
) -> None:
    app.dependency_overrides[get_casdoor_admin] = lambda: UnconfiguredCasdoorAdmin()
    try:
        response = await client.post(
            f"/school/members/{seeded_teacher.user.id}/reset-password",
            headers=_h(mint_token, seeded_school_admin),
        )
    finally:
        app.dependency_overrides.pop(get_casdoor_admin, None)
    assert response.status_code == 503
    assert await _audit_rows(session_factory) == []


# ── 学生 ──────────────────────────────────────────────────────────────


async def test_school_admin_and_teaching_teacher_reset_student(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
    seeded_student: SeededStudent,
    seeded_class,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    username = _register(fake_casdoor, seeded_student.user)
    url = f"/school/students/{seeded_student.student.id}/reset-password"
    for actor in (seeded_school_admin, seeded_teacher.user):
        response = await client.post(url, headers=_h(mint_token, actor))
        _assert_reset_ok(response, fake_casdoor, BIZ_ORG, username, seeded_student.user)
    rows = await _audit_rows(session_factory)
    assert [r.action for r in rows] == ["user.reset_password"] * 2
    assert all(r.target_id == str(seeded_student.user.id) for r in rows)


async def test_non_teaching_teacher_and_cross_tenant_get_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
    seeded_student: SeededStudent,
    seeded_second_teacher: User,
    seeded_class,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    _register(fake_casdoor, seeded_student.user)
    # 同校但不任教这名学生所在班级的教师。
    response = await client.post(
        f"/school/students/{seeded_student.student.id}/reset-password",
        headers=_h(mint_token, seeded_second_teacher),
    )
    assert response.status_code == 404 and response.json()["code"] == "not_found"

    # 他校学生。
    async with session_factory() as session:
        foreign_user = User(
            casdoor_id="u-foreign-stu",
            email="fs@example.com",
            display_name="外校学生",
            pool=UserPool.BIZ,
            status=UserStatus.ACTIVE,
        )
        session.add(foreign_user)
        await session.flush()
        foreign = Student(
            tenant_id=seeded_teacher.other_tenant.id, student_no="F1", name="外校生", user_id=foreign_user.id
        )
        session.add(foreign)
        await session.commit()
        foreign_id = foreign.id
    _register(fake_casdoor, foreign_user)
    response = await client.post(
        f"/school/students/{foreign_id}/reset-password", headers=_h(mint_token, seeded_school_admin)
    )
    assert response.status_code == 404
    assert fake_casdoor.calls_named("set_password") == []


async def test_student_without_account_is_422(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    async with session_factory() as session:
        student = Student(tenant_id=seeded_teacher.home_tenant.id, student_no="N1", name="未开户")
        session.add(student)
        await session.commit()
        student_id = student.id
    response = await client.post(
        f"/school/students/{student_id}/reset-password", headers=_h(mint_token, seeded_school_admin)
    )
    assert response.status_code == 422
    assert response.json()["code"] == "student_has_no_account"
    assert await _audit_rows(session_factory) == []


async def test_student_role_gets_404_on_student_reset(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_student: SeededStudent,
    fake_casdoor: FakeCasdoorAdmin,
) -> None:
    response = await client.post(
        f"/school/students/{seeded_student.student.id}/reset-password",
        headers=_h(mint_token, seeded_student.user),
    )
    assert response.status_code == 404 and response.json()["code"] == "not_found"


async def test_student_reset_unconfigured_is_503_and_writes_nothing(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_school_admin: User,
    seeded_student: SeededStudent,
    session_factory: SessionFactory,
) -> None:
    app.dependency_overrides[get_casdoor_admin] = lambda: UnconfiguredCasdoorAdmin()
    try:
        response = await client.post(
            f"/school/students/{seeded_student.student.id}/reset-password",
            headers=_h(mint_token, seeded_school_admin),
        )
    finally:
        app.dependency_overrides.pop(get_casdoor_admin, None)
    assert response.status_code == 503
    assert await _audit_rows(session_factory) == []
