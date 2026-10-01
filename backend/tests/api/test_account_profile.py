# ruff: noqa: F811
# S105：测试用密码字面量。F811：复用 test_user_password 的 fixture（参数名与导入名同名）。
"""账号资料：添加学生时开通账号、绑定 / 解绑学生邮箱、运营改用户资料、运营切换租户的学校 / 个人模式。

SQLite 内存库 + ``FakeCasdoorAdmin``。重置密码的基本行为见 ``test_user_password.py``。
"""

from __future__ import annotations

from uuid import UUID

from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.auth.casdoor_admin import FakeCasdoorAdmin, UnconfiguredCasdoorAdmin
from jianti_adapters.db.enums import TeacherMode, TenantKind
from jianti_adapters.db.models.billing import TenantSettings
from jianti_adapters.db.models.identity import AuditLog, Tenant, User
from jianti_adapters.db.models.teaching import TeachingClass
from jianti_api.deps import get_casdoor_admin
from jianti_api.main import app
from jianti_core.errors import CasdoorAdminError
from tests.api.conftest import BIZ_ORG, OPS_ORG, MintTokenFn, SeededStudent, SeededTeacher
from tests.api.test_user_password import (  # noqa: F401  (fake_casdoor 是 fixture)
    _add_member,
    _add_ops_user,
    _audit_rows,
    _h,
    _ops,
    _register,
    fake_casdoor,
)

SessionFactory = async_sessionmaker[AsyncSession]


# ── 添加学生时开通账号 ─────────────────────────────────────────────────


async def _create_class(client: AsyncClient, headers: dict[str, str]) -> str:
    response = await client.post(
        "/classes", headers=headers, json={"name": "新班", "grade": "七年级", "schoolYear": "2026"}
    )
    assert response.status_code == 201, response.text
    return str(response.json()["id"])


async def test_add_student_with_username_creates_account_and_returns_password_once(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    headers = _h(mint_token, seeded_teacher.user)
    class_id = await _create_class(client, headers)

    response = await client.post(
        f"/classes/{class_id}/students",
        headers=headers,
        json={"studentNo": "S7001", "name": "李雷", "username": "lilei.01"},
    )
    assert response.status_code == 201, response.text
    body = response.json()
    assert response.headers["cache-control"] == "no-store"
    assert body["username"] == "lilei.01"
    assert len(body["initialPassword"]) == 16
    assert body["account"]["displayName"] == "李雷"
    # 占位邮箱不外露：还没绑定真实邮箱。
    assert body["account"]["email"] is None

    created = fake_casdoor.users[(BIZ_ORG, "lilei.01")]
    assert created["password"] if "password" in created else True
    assert fake_casdoor.calls_named("create_user")[0]["password"] == body["initialPassword"]
    assert fake_casdoor.calls_named("create_user")[0]["email"] == "lilei.01@student.invalid"

    rows = await _audit_rows(session_factory)
    assert [r.action for r in rows] == ["student.account_create"]
    assert body["initialPassword"] not in repr(rows[0].detail)

    # 再读班级详情：账号状态在，密码不在。
    detail = await client.get(f"/classes/{class_id}", headers=headers)
    student = detail.json()["students"][0]
    assert student["account"]["displayName"] == "李雷"
    assert "initialPassword" not in student


async def test_add_student_without_username_creates_roster_row_only(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    fake_casdoor: FakeCasdoorAdmin,
) -> None:
    headers = _h(mint_token, seeded_teacher.user)
    class_id = await _create_class(client, headers)
    response = await client.post(
        f"/classes/{class_id}/students", headers=headers, json={"studentNo": "S7002", "name": "韩梅梅"}
    )
    assert response.status_code == 201, response.text
    body = response.json()
    assert body["account"] is None
    assert body["username"] is None
    assert body["initialPassword"] is None
    assert fake_casdoor.calls_named("create_user") == []


async def test_add_student_username_taken_is_409_and_writes_no_student(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    fake_casdoor: FakeCasdoorAdmin,
) -> None:
    headers = _h(mint_token, seeded_teacher.user)
    class_id = await _create_class(client, headers)
    fake_casdoor.users[(BIZ_ORG, "taken-name")] = {"id": "x", "email": "t@x.com", "display_name": "t"}
    response = await client.post(
        f"/classes/{class_id}/students",
        headers=headers,
        json={"studentNo": "S7003", "name": "占用", "username": "taken-name"},
    )
    assert response.status_code == 409, response.text
    assert response.json()["code"] == "username_taken"
    assert fake_casdoor.calls_named("create_user") == []
    # 请求整体回滚：班里没有这名学生。
    detail = await client.get(f"/classes/{class_id}", headers=headers)
    assert detail.json()["students"] == []


async def test_add_student_username_format_is_422(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    fake_casdoor: FakeCasdoorAdmin,
) -> None:
    headers = _h(mint_token, seeded_teacher.user)
    class_id = await _create_class(client, headers)
    for bad in ("ab", "有中文", "has space", "-lead", "x" * 33):
        response = await client.post(
            f"/classes/{class_id}/students",
            headers=headers,
            json={"studentNo": "S7004", "name": "格式", "username": bad},
        )
        assert response.status_code == 422, (bad, response.text)


async def test_add_student_with_username_when_student_already_has_account_is_409(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    fake_casdoor: FakeCasdoorAdmin,
) -> None:
    headers = _h(mint_token, seeded_teacher.user)
    class_id = await _create_class(client, headers)
    response = await client.post(
        f"/classes/{class_id}/students",
        headers=headers,
        json={
            "studentNo": seeded_student.student.student_no,
            "name": seeded_student.student.name,
            "username": "another-name",
        },
    )
    assert response.status_code == 409, response.text
    assert response.json()["code"] == "student_already_has_account"
    assert fake_casdoor.calls_named("create_user") == []


async def test_add_student_with_username_unconfigured_casdoor_is_503_and_writes_nothing(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: SessionFactory,
) -> None:
    headers = _h(mint_token, seeded_teacher.user)
    class_id = await _create_class(client, headers)
    app.dependency_overrides[get_casdoor_admin] = lambda: UnconfiguredCasdoorAdmin()
    try:
        response = await client.post(
            f"/classes/{class_id}/students",
            headers=headers,
            json={"studentNo": "S7005", "name": "无服务", "username": "no-service"},
        )
    finally:
        app.dependency_overrides.pop(get_casdoor_admin, None)
    assert response.status_code == 503, response.text
    detail = await client.get(f"/classes/{class_id}", headers=headers)
    assert detail.json()["students"] == []


async def test_add_student_casdoor_failure_is_502_and_rolls_back_student(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    fake_casdoor: FakeCasdoorAdmin,
) -> None:
    headers = _h(mint_token, seeded_teacher.user)
    class_id = await _create_class(client, headers)
    fake_casdoor.fail_with = CasdoorAdminError(reason="boom")
    response = await client.post(
        f"/classes/{class_id}/students",
        headers=headers,
        json={"studentNo": "S7006", "name": "失败", "username": "will-fail"},
    )
    assert response.status_code == 502, response.text
    fake_casdoor.fail_with = None
    detail = await client.get(f"/classes/{class_id}", headers=headers)
    assert detail.json()["students"] == []


# ── 绑定 / 解绑学生邮箱 ────────────────────────────────────────────────


async def test_school_admin_binds_then_unbinds_student_email(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_school_admin: User,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    admin = _h(mint_token, seeded_school_admin)
    username = _register(fake_casdoor, seeded_student.user)

    bound = await client.put(
        f"/school/students/{seeded_student.student.id}/email",
        headers=admin,
        json={"email": "Kid@Example.com"},
    )
    assert bound.status_code == 200, bound.text
    assert bound.json()["email"] == "Kid@Example.com"
    assert fake_casdoor.users[(BIZ_ORG, username)]["email"] == "Kid@Example.com"
    async with session_factory() as session:
        local = await session.get(User, seeded_student.user.id)
        assert local is not None and local.email == "Kid@Example.com"

    # 名册里能看到绑定的邮箱。
    detail = await client.get(f"/classes/{seeded_class.id}", headers=admin)
    assert detail.json()["students"][0]["account"]["email"] == "Kid@Example.com"

    unbound = await client.put(
        f"/school/students/{seeded_student.student.id}/email", headers=admin, json={"email": None}
    )
    assert unbound.status_code == 200, unbound.text
    assert unbound.json()["email"] is None
    assert fake_casdoor.users[(BIZ_ORG, username)]["email"] == f"{username}@student.invalid"
    detail = await client.get(f"/classes/{seeded_class.id}", headers=admin)
    assert detail.json()["students"][0]["account"]["email"] is None

    rows = await _audit_rows(session_factory)
    assert [r.action for r in rows] == ["user.update_profile", "user.update_profile"]
    assert rows[0].detail["bound"] is True and rows[1].detail["bound"] is False


async def test_teaching_teacher_can_bind_but_other_teacher_and_student_get_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    _register(fake_casdoor, seeded_student.user)
    url = f"/school/students/{seeded_student.student.id}/email"
    ok = await client.put(url, headers=_h(mint_token, seeded_teacher.user), json={"email": "a@b.com"})
    assert ok.status_code == 200, ok.text

    other = await _add_member(session_factory, seeded_teacher.home_tenant, "other-teacher")
    denied = await client.put(url, headers=_h(mint_token, other), json={"email": "c@d.com"})
    assert denied.status_code == 404
    as_student = await client.put(
        url, headers={"Authorization": f"Bearer {seeded_student.token}"}, json={"email": "c@d.com"}
    )
    assert as_student.status_code == 404


async def test_bind_email_conflicts_are_409_email_taken(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_school_admin: User,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    fake_casdoor: FakeCasdoorAdmin,
) -> None:
    admin = _h(mint_token, seeded_school_admin)
    _register(fake_casdoor, seeded_student.user)
    fake_casdoor.users[(BIZ_ORG, "someone-else")] = {
        "id": "other-id",
        "email": "used@example.com",
        "display_name": "x",
    }
    url = f"/school/students/{seeded_student.student.id}/email"
    # 账号服务里已被别人占用（大小写不敏感）。
    response = await client.put(url, headers=admin, json={"email": "USED@example.com"})
    assert response.status_code == 409, response.text
    assert response.json()["code"] == "email_taken"
    assert fake_casdoor.calls_named("update_user") == []
    # 本地镜像里同池另一用户占用（账号服务没有这条记录）也算冲突：校管自己的邮箱是 admin@example.com。
    local = await client.put(url, headers=admin, json={"email": "admin@example.com"})
    assert local.status_code == 409
    assert local.json()["code"] == "email_taken"


async def test_bind_email_rejects_bad_format_and_placeholder_and_missing_key(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_school_admin: User,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    fake_casdoor: FakeCasdoorAdmin,
) -> None:
    admin = _h(mint_token, seeded_school_admin)
    _register(fake_casdoor, seeded_student.user)
    url = f"/school/students/{seeded_student.student.id}/email"
    for body in ({"email": "not-an-email"}, {"email": "x@student.invalid"}, {}):
        response = await client.put(url, headers=admin, json=body)
        assert response.status_code == 422, (body, response.text)


async def test_bind_email_student_without_account_is_422_and_unconfigured_is_503(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_school_admin: User,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    admin = _h(mint_token, seeded_school_admin)
    url = f"/school/students/{seeded_student.student.id}/email"
    # 账号服务里查不到这个账号 → 422 user_not_resettable。
    missing = await client.put(url, headers=admin, json={"email": "a@b.com"})
    assert missing.status_code == 422
    assert missing.json()["code"] == "user_not_resettable"

    _register(fake_casdoor, seeded_student.user)
    app.dependency_overrides[get_casdoor_admin] = lambda: UnconfiguredCasdoorAdmin()
    try:
        unconfigured = await client.put(url, headers=admin, json={"email": "a@b.com"})
    finally:
        app.dependency_overrides[get_casdoor_admin] = lambda: fake_casdoor
    assert unconfigured.status_code == 503
    assert await _audit_rows(session_factory) == []


# ── 运营修改用户资料 ───────────────────────────────────────────────────


async def test_ops_updates_display_name_and_email_in_casdoor_and_locally(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    await _add_ops_user(session_factory)
    username = _register(fake_casdoor, seeded_teacher.user)
    response = await client.patch(
        f"/platform/users/{seeded_teacher.user.id}",
        headers=_ops(mint_token),
        json={"displayName": "  新名字 ", "email": "new.teacher@example.com"},
    )
    assert response.status_code == 200, response.text
    assert response.json() == {
        "id": str(seeded_teacher.user.id),
        "email": "new.teacher@example.com",
        "displayName": "新名字",
    }
    user = fake_casdoor.users[(BIZ_ORG, username)]
    assert user["email"] == "new.teacher@example.com"
    assert user["display_name"] == "新名字"
    rows = await _audit_rows(session_factory)
    assert [r.action for r in rows] == ["user.update_profile"]
    assert rows[0].detail["fields"] == ["displayName", "email"]


async def test_ops_updates_ops_pool_user_in_ops_org(
    client: AsyncClient,
    mint_token: MintTokenFn,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    other = await _add_ops_user(session_factory, "u-ops-other")
    await _add_ops_user(session_factory)
    username = _register(fake_casdoor, other, org=OPS_ORG)
    response = await client.patch(
        f"/platform/users/{other.id}", headers=_ops(mint_token), json={"email": "ops2@example.com"}
    )
    assert response.status_code == 200, response.text
    assert fake_casdoor.users[(OPS_ORG, username)]["email"] == "ops2@example.com"


async def test_ops_update_validation_conflict_and_not_found(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    await _add_ops_user(session_factory)
    _register(fake_casdoor, seeded_teacher.user)
    headers = _ops(mint_token)
    url = f"/platform/users/{seeded_teacher.user.id}"
    assert (await client.patch(url, headers=headers, json={})).status_code == 422
    assert (await client.patch(url, headers=headers, json={"displayName": "   "})).status_code == 422
    assert (await client.patch(url, headers=headers, json={"email": "bad"})).status_code == 422
    assert (await client.patch(url, headers=headers, json={"email": "x@student.invalid"})).status_code == 422
    # 与运营池自己的邮箱不冲突（不同池），但与同池另一人冲突。
    taken = await _add_member(session_factory, seeded_teacher.home_tenant, "taken")
    clash = await client.patch(url, headers=headers, json={"email": taken.email})
    assert clash.status_code == 409
    assert clash.json()["code"] == "email_taken"
    missing = await client.patch(
        "/platform/users/00000000-0000-0000-0000-000000000000", headers=headers, json={"displayName": "x"}
    )
    assert missing.status_code == 404


async def test_ops_update_no_change_writes_no_audit_and_business_token_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    await _add_ops_user(session_factory)
    _register(fake_casdoor, seeded_teacher.user)
    unchanged = await client.patch(
        f"/platform/users/{seeded_teacher.user.id}",
        headers=_ops(mint_token),
        json={"displayName": seeded_teacher.user.display_name},
    )
    assert unchanged.status_code == 200
    assert fake_casdoor.calls_named("update_user") == []
    assert await _audit_rows(session_factory) == []
    biz = await client.patch(
        f"/platform/users/{seeded_teacher.user.id}",
        headers=_h(mint_token, seeded_teacher.user),
        json={"displayName": "x"},
    )
    assert biz.status_code in (401, 403, 404)


async def test_ops_update_casdoor_failure_is_502_and_keeps_local_unchanged(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    await _add_ops_user(session_factory)
    _register(fake_casdoor, seeded_teacher.user)
    original = seeded_teacher.user.email
    fake_casdoor.fail_with = CasdoorAdminError(reason="boom")
    response = await client.patch(
        f"/platform/users/{seeded_teacher.user.id}", headers=_ops(mint_token), json={"email": "z@z.com"}
    )
    assert response.status_code == 502
    async with session_factory() as session:
        local = await session.get(User, seeded_teacher.user.id)
        assert local is not None and local.email == original
    assert await _audit_rows(session_factory) == []


# ── 租户：学校 / 个人模式 ──────────────────────────────────────────────


async def _tenant_mode(factory: SessionFactory, tenant_id: str) -> tuple[TenantKind, TeacherMode | None]:
    async with factory() as session:
        tenant = (await session.execute(select(Tenant).where(Tenant.id == UUID(tenant_id)))).scalar_one()
        row = (
            await session.execute(select(TenantSettings).where(TenantSettings.tenant_id == tenant.id))
        ).scalar_one_or_none()
        return tenant.kind, None if row is None else row.teacher_mode


async def test_ops_switches_tenant_between_school_and_personal(
    client: AsyncClient,
    mint_token: MintTokenFn,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    headers = _ops(mint_token)
    created = await client.post(
        "/platform/tenants",
        headers=headers,
        json={"kind": "school", "name": "切换学校", "adminEmail": "boss@example.com"},
    )
    assert created.status_code == 201, created.text
    tenant_id = created.json()["tenant"]["id"]
    assert await _tenant_mode(session_factory, tenant_id) == (TenantKind.SCHOOL, TeacherMode.SCHOOL)

    to_personal = await client.patch(
        f"/platform/tenants/{tenant_id}", headers=headers, json={"kind": "personal"}
    )
    assert to_personal.status_code == 200, to_personal.text
    assert to_personal.json()["kind"] == "personal"
    assert to_personal.json()["name"] == "切换学校"
    assert await _tenant_mode(session_factory, tenant_id) == (TenantKind.PERSONAL, TeacherMode.PERSONAL)

    back = await client.patch(
        f"/platform/tenants/{tenant_id}", headers=headers, json={"kind": "school", "name": "改名并切回"}
    )
    assert back.status_code == 200
    assert back.json()["kind"] == "school"
    assert back.json()["name"] == "改名并切回"
    assert await _tenant_mode(session_factory, tenant_id) == (TenantKind.SCHOOL, TeacherMode.SCHOOL)

    async with session_factory() as session:
        logs = [
            log
            for log in (await session.execute(select(AuditLog))).scalars().all()
            if log.action == "tenant.update"
        ]
    assert [log.detail.get("kindTo") for log in logs] == ["personal", "school"]


async def test_tenant_update_validation_and_noop(
    client: AsyncClient,
    mint_token: MintTokenFn,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    headers = _ops(mint_token)
    created = await client.post(
        "/platform/tenants",
        headers=headers,
        json={"kind": "personal", "name": "个人空间", "adminEmail": "solo@example.com"},
    )
    tenant_id = created.json()["tenant"]["id"]
    url = f"/platform/tenants/{tenant_id}"
    assert (await client.patch(url, headers=headers, json={})).status_code == 422
    assert (await client.patch(url, headers=headers, json={"kind": "platform"})).status_code == 422
    assert (await client.patch(url, headers=headers, json={"kind": "bogus"})).status_code == 422
    # 切到当前模式 = 无变化，不写审计。
    same = await client.patch(url, headers=headers, json={"kind": "personal"})
    assert same.status_code == 200
    async with session_factory() as session:
        actions = [log.action for log in (await session.execute(select(AuditLog))).scalars().all()]
    assert "tenant.update" not in actions


# ── 停用同步：没有本地邮箱的账号（名册带账号的学生）也能同步到账号服务 ──────────────


async def test_disable_syncs_casdoor_for_user_without_local_email(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_student: SeededStudent,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    await _add_ops_user(session_factory)
    async with session_factory() as session:
        local = await session.get(User, seeded_student.user.id)
        assert local is not None
        local.email = None
        await session.commit()
    username = _register(fake_casdoor, seeded_student.user)
    response = await client.post(
        f"/platform/users/{seeded_student.user.id}/disable", headers=_ops(mint_token)
    )
    assert response.status_code == 200, response.text
    assert response.json()["casdoorSynced"] is True
    assert fake_casdoor.users[(BIZ_ORG, username)]["forbidden"] is True
