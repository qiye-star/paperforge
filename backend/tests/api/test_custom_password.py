# ruff: noqa: S105, F811
# S105：到处是测试用密码字面量。F811：复用 test_user_password 的 fixture（参数名与导入名同名）。
"""自定义密码（管理员重置时指定新密码）与登录用户自助修改密码。SQLite 内存库 + ``FakeCasdoorAdmin``。

重置的基本行为（权限、审计、503/502）见 ``test_user_password.py``；这里只测新增的两块：
1. 重置请求体带 ``newPassword``：用它、响应不回显、规则校验；
2. ``POST /account/change-password``：必须带当前密码、规则校验、只改自己、审计。
"""

from __future__ import annotations

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.auth.casdoor_admin import FakeCasdoorAdmin, UnconfiguredCasdoorAdmin
from jianti_adapters.db.models.identity import User
from jianti_api.deps import get_casdoor_admin
from jianti_api.main import app
from jianti_core.errors import CasdoorAdminError
from tests.api.conftest import BIZ_ORG, OPS_ORG, MintTokenFn, SeededStudent, SeededTeacher
from tests.api.test_user_password import (  # noqa: F401  (fake_casdoor 是 fixture，需要在本模块命名空间里)
    _add_ops_user,
    _audit_rows,
    _h,
    _ops,
    _register,
    fake_casdoor,
)

SessionFactory = async_sessionmaker[AsyncSession]

NEW_PASSWORD = "NewPass-2026"
OLD_PASSWORD = "OldPass-1111"


# ── 管理员自定义密码 ───────────────────────────────────────────────────


async def test_ops_reset_with_custom_password_is_used_and_not_echoed(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    await _add_ops_user(session_factory)
    username = _register(fake_casdoor, seeded_teacher.user)
    response = await client.post(
        f"/platform/users/{seeded_teacher.user.id}/reset-password",
        headers=_ops(mint_token),
        json={"newPassword": NEW_PASSWORD},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["userId"] == str(seeded_teacher.user.id)
    assert body["initialPassword"] is None
    assert NEW_PASSWORD not in response.text
    assert response.headers["cache-control"] == "no-store"
    assert fake_casdoor.users[(BIZ_ORG, username)]["password"] == NEW_PASSWORD
    rows = await _audit_rows(session_factory)
    assert [r.action for r in rows] == ["user.reset_password"]
    assert rows[0].detail["custom"] is True
    assert NEW_PASSWORD not in repr(rows[0].detail)


async def test_school_admin_reset_teacher_and_student_with_custom_password(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
    seeded_student: SeededStudent,
    seeded_class,
    fake_casdoor: FakeCasdoorAdmin,
) -> None:
    admin_h = _h(mint_token, seeded_school_admin)
    teacher_name = _register(fake_casdoor, seeded_teacher.user)
    student_name = _register(fake_casdoor, seeded_student.user)

    teacher = await client.post(
        f"/school/members/{seeded_teacher.user.id}/reset-password",
        headers=admin_h,
        json={"newPassword": "teach-123"},
    )
    student = await client.post(
        f"/school/students/{seeded_student.student.id}/reset-password",
        headers=admin_h,
        json={"newPassword": "stu-456"},
    )
    assert teacher.status_code == 200 and student.status_code == 200
    assert teacher.json()["initialPassword"] is None and student.json()["initialPassword"] is None
    assert fake_casdoor.users[(BIZ_ORG, teacher_name)]["password"] == "teach-123"
    assert fake_casdoor.users[(BIZ_ORG, student_name)]["password"] == "stu-456"


async def test_empty_body_or_empty_object_still_generates_initial_password(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    """兼容旧调用：不带请求体或带 ``{}``，都由系统生成 16 位一次性初始密码并返回。"""
    await _add_ops_user(session_factory)
    username = _register(fake_casdoor, seeded_teacher.user)
    url = f"/platform/users/{seeded_teacher.user.id}/reset-password"
    for kwargs in ({}, {"json": {}}):
        response = await client.post(url, headers=_ops(mint_token), **kwargs)
        assert response.status_code == 200, response.text
        password = response.json()["initialPassword"]
        assert len(password) == 16
        assert fake_casdoor.users[(BIZ_ORG, username)]["password"] == password
    rows = await _audit_rows(session_factory)
    assert [r.detail["custom"] for r in rows] == [False, False]


@pytest.mark.parametrize(
    "bad",
    ["12345", "has space1", "tab\tbad1", "x" * 65, ""],
    ids=["too-short", "space", "tab", "too-long", "empty"],
)
async def test_custom_password_rules_are_enforced_and_nothing_changes(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
    bad: str,
) -> None:
    await _add_ops_user(session_factory)
    _register(fake_casdoor, seeded_teacher.user)
    response = await client.post(
        f"/platform/users/{seeded_teacher.user.id}/reset-password",
        headers=_ops(mint_token),
        json={"newPassword": bad},
    )
    assert response.status_code == 422, response.text
    assert fake_casdoor.calls_named("set_password") == []
    assert await _audit_rows(session_factory) == []


async def test_six_char_password_without_character_classes_is_accepted(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    """规则是"至少 6 位、不限字符"：纯数字、纯字母、符号都行。"""
    await _add_ops_user(session_factory)
    username = _register(fake_casdoor, seeded_teacher.user)
    for pw in ("123456", "abcdef", "!@#$%^"):
        response = await client.post(
            f"/platform/users/{seeded_teacher.user.id}/reset-password",
            headers=_ops(mint_token),
            json={"newPassword": pw},
        )
        assert response.status_code == 200, (pw, response.text)
        assert fake_casdoor.users[(BIZ_ORG, username)]["password"] == pw


# ── 自助修改密码 ───────────────────────────────────────────────────────


def _body(current: str = OLD_PASSWORD, new: str = NEW_PASSWORD) -> dict[str, str]:
    return {"currentPassword": current, "newPassword": new}


async def test_user_changes_own_password_with_correct_current_password(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    username = _register(fake_casdoor, seeded_teacher.user)
    fake_casdoor.users[(BIZ_ORG, username)]["password"] = OLD_PASSWORD

    response = await client.post(
        "/account/change-password", headers=_h(mint_token, seeded_teacher.user), json=_body()
    )
    assert response.status_code == 200, response.text
    assert response.json() == {"changed": True}
    assert response.headers["cache-control"] == "no-store"
    assert NEW_PASSWORD not in response.text and OLD_PASSWORD not in response.text
    assert fake_casdoor.users[(BIZ_ORG, username)]["password"] == NEW_PASSWORD

    rows = await _audit_rows(session_factory)
    assert [r.action for r in rows] == ["user.change_password"]
    row = rows[0]
    assert row.actor_user_id == seeded_teacher.user.id and row.target_id == str(seeded_teacher.user.id)
    assert row.actor_pool == "biz" and row.tenant_id == seeded_teacher.home_tenant.id
    assert NEW_PASSWORD not in repr(row.detail) and OLD_PASSWORD not in repr(row.detail)


async def test_student_and_school_admin_can_also_change_own_password(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_school_admin: User,
    seeded_student: SeededStudent,
    fake_casdoor: FakeCasdoorAdmin,
) -> None:
    for user in (seeded_school_admin, seeded_student.user):
        username = _register(fake_casdoor, user)
        fake_casdoor.users[(BIZ_ORG, username)]["password"] = OLD_PASSWORD
        response = await client.post("/account/change-password", headers=_h(mint_token, user), json=_body())
        assert response.status_code == 200, response.text
        assert fake_casdoor.users[(BIZ_ORG, username)]["password"] == NEW_PASSWORD


async def test_ops_user_changes_own_password_in_ops_org(
    client: AsyncClient,
    mint_token: MintTokenFn,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    me = await _add_ops_user(session_factory)
    username = _register(fake_casdoor, me, org=OPS_ORG)
    fake_casdoor.users[(OPS_ORG, username)]["password"] = OLD_PASSWORD
    response = await client.post("/account/change-password", headers=_ops(mint_token), json=_body())
    assert response.status_code == 200, response.text
    assert fake_casdoor.users[(OPS_ORG, username)]["password"] == NEW_PASSWORD
    assert fake_casdoor.calls_named("change_password")[-1]["organization"] == OPS_ORG
    rows = await _audit_rows(session_factory)
    assert rows[0].actor_pool == "ops" and rows[0].action == "user.change_password"


async def test_wrong_current_password_is_422_and_password_unchanged(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    username = _register(fake_casdoor, seeded_teacher.user)
    fake_casdoor.users[(BIZ_ORG, username)]["password"] = OLD_PASSWORD
    response = await client.post(
        "/account/change-password",
        headers=_h(mint_token, seeded_teacher.user),
        json=_body(current="WrongPass-0000"),
    )
    assert response.status_code == 422
    assert response.json()["code"] == "current_password_invalid"
    assert fake_casdoor.users[(BIZ_ORG, username)]["password"] == OLD_PASSWORD
    assert await _audit_rows(session_factory) == []


async def test_new_password_equal_to_current_is_rejected_before_calling_casdoor(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    fake_casdoor: FakeCasdoorAdmin,
) -> None:
    _register(fake_casdoor, seeded_teacher.user)
    response = await client.post(
        "/account/change-password",
        headers=_h(mint_token, seeded_teacher.user),
        json=_body(current=OLD_PASSWORD, new=OLD_PASSWORD),
    )
    assert response.status_code == 422
    assert response.json()["code"] == "password_unchanged"
    assert fake_casdoor.calls_named("change_password") == []


@pytest.mark.parametrize(
    "bad", ["12345", "has space1", "x" * 65, ""], ids=["too-short", "space", "too-long", "empty"]
)
async def test_new_password_rules_apply_to_self_service(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    fake_casdoor: FakeCasdoorAdmin,
    bad: str,
) -> None:
    _register(fake_casdoor, seeded_teacher.user)
    response = await client.post(
        "/account/change-password", headers=_h(mint_token, seeded_teacher.user), json=_body(new=bad)
    )
    assert response.status_code == 422, response.text
    assert fake_casdoor.calls_named("change_password") == []


async def test_missing_current_password_field_is_422(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    fake_casdoor: FakeCasdoorAdmin,
) -> None:
    _register(fake_casdoor, seeded_teacher.user)
    response = await client.post(
        "/account/change-password",
        headers=_h(mint_token, seeded_teacher.user),
        json={"newPassword": NEW_PASSWORD},
    )
    assert response.status_code == 422
    assert fake_casdoor.calls_named("change_password") == []


async def test_change_password_requires_authentication(
    client: AsyncClient, fake_casdoor: FakeCasdoorAdmin
) -> None:
    response = await client.post("/account/change-password", json=_body())
    assert response.status_code == 401
    assert fake_casdoor.calls_named("change_password") == []


async def test_token_from_unknown_organization_cannot_change_password(
    client: AsyncClient,
    mint_token: MintTokenFn,
    fake_casdoor: FakeCasdoorAdmin,
) -> None:
    token = mint_token(sub="u-stranger", organization="some-other-org", audience="jianti-teacher")
    response = await client.post(
        "/account/change-password", headers={"Authorization": f"Bearer {token}"}, json=_body()
    )
    assert response.status_code == 404
    assert fake_casdoor.calls_named("change_password") == []


async def test_account_missing_in_casdoor_is_422_user_not_resettable(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    fake_casdoor: FakeCasdoorAdmin,
) -> None:
    response = await client.post(
        "/account/change-password", headers=_h(mint_token, seeded_teacher.user), json=_body()
    )
    assert response.status_code == 422
    assert response.json()["code"] == "user_not_resettable"


async def test_change_password_unconfigured_is_503_and_casdoor_failure_is_502(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: SessionFactory,
) -> None:
    headers = _h(mint_token, seeded_teacher.user)
    app.dependency_overrides[get_casdoor_admin] = lambda: UnconfiguredCasdoorAdmin()
    try:
        unconfigured = await client.post("/account/change-password", headers=headers, json=_body())
    finally:
        app.dependency_overrides.pop(get_casdoor_admin, None)
    assert unconfigured.status_code == 503
    assert unconfigured.json()["code"] == "casdoor_admin_unavailable"

    fake = FakeCasdoorAdmin()
    _register(fake, seeded_teacher.user)
    fake.fail_with = CasdoorAdminError(reason="ConnectError")
    app.dependency_overrides[get_casdoor_admin] = lambda: fake
    try:
        failed = await client.post("/account/change-password", headers=headers, json=_body())
    finally:
        app.dependency_overrides.pop(get_casdoor_admin, None)
    assert failed.status_code == 502
    assert failed.json()["code"] == "casdoor_admin_failed"
    assert await _audit_rows(session_factory) == []


async def test_cannot_change_someone_elses_password_via_body_fields(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
    fake_casdoor: FakeCasdoorAdmin,
) -> None:
    """请求体里塞别人的标识没有用：只认 token 里的 sub。"""
    mine = _register(fake_casdoor, seeded_teacher.user)
    other = _register(fake_casdoor, seeded_school_admin)
    fake_casdoor.users[(BIZ_ORG, mine)]["password"] = OLD_PASSWORD
    fake_casdoor.users[(BIZ_ORG, other)]["password"] = "Other-Pass-9"
    body = {**_body(), "userId": str(seeded_school_admin.id), "username": other, "organization": BIZ_ORG}
    response = await client.post(
        "/account/change-password", headers=_h(mint_token, seeded_teacher.user), json=body
    )
    assert response.status_code == 200
    assert fake_casdoor.users[(BIZ_ORG, mine)]["password"] == NEW_PASSWORD
    assert fake_casdoor.users[(BIZ_ORG, other)]["password"] == "Other-Pass-9"
