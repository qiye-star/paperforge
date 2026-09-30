"""阶段 14 C1：学校成员、邀请与班级任教（``/school/members|invitations|classes/{id}/teachers``）。

SQLite 内存库 + ``FakeCasdoorAdmin``（覆盖 ``get_casdoor_admin``）。邀请接受走 ``/auth/exchange`` 桩，
复用 ``test_invitations_service.patched_auth``。
"""

from __future__ import annotations

from collections.abc import Iterator
from typing import Any
from uuid import UUID, uuid4

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.auth.casdoor_admin import FakeCasdoorAdmin, UnconfiguredCasdoorAdmin
from jianti_adapters.db.enums import (
    ClassTeacherRole,
    InvitationStatus,
    MembershipRole,
    MembershipStatus,
    UserPool,
    UserStatus,
)
from jianti_adapters.db.models.bank import Question
from jianti_adapters.db.models.identity import AuditLog, Invitation, Tenant, TenantMember, User
from jianti_adapters.db.models.ingestion import Document
from jianti_adapters.db.models.papers import Paper
from jianti_adapters.db.models.teaching import ClassTeacher, TeachingClass
from jianti_api.deps import get_casdoor_admin
from jianti_api.main import app
from tests.api.conftest import MintTokenFn, SeededTeacher
from tests.api.test_invitations_service import (  # noqa: F401  (patched_auth 是 pytest fixture)
    _EXCHANGE_BODY,
    _claims,
    patched_auth,
)

SessionFactory = async_sessionmaker[AsyncSession]


@pytest.fixture
def fake_casdoor() -> Iterator[FakeCasdoorAdmin]:
    fake = FakeCasdoorAdmin()
    app.dependency_overrides[get_casdoor_admin] = lambda: fake
    yield fake
    app.dependency_overrides.pop(get_casdoor_admin, None)


def _h(mint_token: MintTokenFn, user: User) -> dict[str, str]:
    return {"Authorization": f"Bearer {mint_token(sub=user.casdoor_id)}"}


async def _add_user(
    factory: SessionFactory,
    tenant: Tenant,
    *,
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


async def _add_class(factory: SessionFactory, tenant: Tenant, name: str = "七年级一班") -> TeachingClass:
    async with factory() as session:
        klass = TeachingClass(
            tenant_id=tenant.id, name=name, grade="七年级", subject="数学", school_year="2026"
        )
        session.add(klass)
        await session.commit()
        return klass


# ── 角色门 ─────────────────────────────────────────────────────────────


async def test_teacher_gets_404_on_every_endpoint(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    fake_casdoor: FakeCasdoorAdmin,
) -> None:
    headers = _h(mint_token, seeded_teacher.user)
    requests: list[tuple[str, str, dict[str, Any] | None]] = [
        ("GET", "/school/members", None),
        ("POST", "/school/invitations", {"email": "x@example.com", "role": "teacher"}),
        ("GET", "/school/invitations", None),
        ("DELETE", f"/school/invitations/{uuid4()}", None),
        ("POST", f"/school/members/{uuid4()}/disable", None),
        ("POST", f"/school/members/{uuid4()}/enable", None),
        ("PUT", f"/school/classes/{uuid4()}/teachers", {"teachers": []}),
    ]
    for method, path, body in requests:
        response = await client.request(method, path, headers=headers, json=body)
        assert response.status_code == 404, f"{method} {path} -> {response.status_code}"
        assert response.json()["code"] == "not_found"
    assert fake_casdoor.calls == []


async def test_student_gets_404(client: AsyncClient, seeded_student: Any) -> None:
    response = await client.get(
        "/school/members", headers={"Authorization": f"Bearer {seeded_student.token}"}
    )
    assert response.status_code == 404


# ── 成员列表 ───────────────────────────────────────────────────────────


async def test_list_members_with_filters_classes_and_isolation(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
) -> None:
    home = seeded_teacher.home_tenant
    disabled = await _add_user(session_factory, home, key="off", status=MembershipStatus.DISABLED)
    await _add_user(session_factory, seeded_teacher.other_tenant, key="foreign")
    klass = await _add_class(session_factory, home)
    async with session_factory() as session:
        session.add(
            ClassTeacher(
                tenant_id=home.id,
                class_id=klass.id,
                user_id=seeded_teacher.user.id,
                role=ClassTeacherRole.LEAD,
            )
        )
        (await session.get(TeachingClass, klass.id)).head_teacher_id = seeded_teacher.user.id  # type: ignore[union-attr]
        await session.commit()
    headers = _h(mint_token, seeded_school_admin)

    body = (await client.get("/school/members", headers=headers)).json()
    emails = {i["email"] for i in body["items"]}
    assert emails == {"teacher@example.com", "admin@example.com", "off@example.com"}
    assert body["pagination"]["total"] == 3
    teacher = next(i for i in body["items"] if i["email"] == "teacher@example.com")
    assert teacher["role"] == "teacher"
    assert teacher["status"] == "active"
    assert teacher["classes"] == [
        {"classId": str(klass.id), "name": "七年级一班", "role": "lead", "isHead": True}
    ]

    only_admin = (await client.get("/school/members?role=school_admin", headers=headers)).json()
    assert [i["email"] for i in only_admin["items"]] == ["admin@example.com"]
    only_disabled = (await client.get("/school/members?status=disabled", headers=headers)).json()
    assert [i["userId"] for i in only_disabled["items"]] == [str(disabled.id)]
    searched = (await client.get("/school/members?q=TEACHER@", headers=headers)).json()
    assert [i["email"] for i in searched["items"]] == ["teacher@example.com"]
    paged = (await client.get("/school/members?pageSize=2&page=2", headers=headers)).json()
    assert len(paged["items"]) == 1
    assert paged["pagination"]["pageCount"] == 2

    bad = await client.get("/school/members?role=student", headers=headers)
    assert bad.status_code == 422


# ── 邀请 ───────────────────────────────────────────────────────────────


async def test_invite_create_list_revoke_flow_with_audit(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
    fake_casdoor: FakeCasdoorAdmin,
) -> None:
    headers = _h(mint_token, seeded_school_admin)
    created = await client.post(
        "/school/invitations", headers=headers, json={"email": "New.Person@Example.com", "role": "teacher"}
    )
    assert created.status_code == 201, created.text
    assert created.headers["cache-control"] == "no-store"  # 终审 I5：一次性初始密码不许被缓存
    body = created.json()
    assert body["invitation"]["email"] == "new.person@example.com"
    assert body["invitation"]["role"] == "teacher"
    assert body["invitation"]["status"] == "pending"
    assert len(body["initialPassword"]) == 16
    assert body["loginUrl"].startswith("http")
    assert "token" not in body["invitation"]
    inv_id = body["invitation"]["id"]

    dup = await client.post("/school/invitations", headers=headers, json={"email": "new.person@example.com"})
    assert dup.status_code == 409
    assert dup.json()["code"] == "invitation_exists"

    listed = (await client.get("/school/invitations", headers=headers)).json()
    assert [i["id"] for i in listed["items"]] == [inv_id]

    revoked = await client.delete(f"/school/invitations/{inv_id}", headers=headers)
    assert revoked.status_code == 204
    assert revoked.content == b""
    assert (await client.get("/school/invitations", headers=headers)).json()["items"] == []
    everything = (await client.get("/school/invitations?status=all", headers=headers)).json()
    assert [(i["id"], i["status"]) for i in everything["items"]] == [(inv_id, "revoked")]
    again = await client.delete(f"/school/invitations/{inv_id}", headers=headers)
    assert again.status_code == 409
    assert again.json()["code"] == "invitation_not_pending"

    async with session_factory() as session:
        actions = (
            await session.execute(
                select(AuditLog.action, AuditLog.tenant_id, AuditLog.actor_user_id).order_by(
                    AuditLog.created_at
                )
            )
        ).all()
    assert [a for a, _, _ in actions] == ["member.invite", "member.revoke_invite"]
    assert all(t == seeded_teacher.home_tenant.id and u == seeded_school_admin.id for _, t, u in actions)


async def test_invite_existing_casdoor_account_has_null_password(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_school_admin: User,
    fake_casdoor: FakeCasdoorAdmin,
) -> None:
    headers = _h(mint_token, seeded_school_admin)
    first = await client.post("/school/invitations", headers=headers, json={"email": "a@example.com"})
    assert first.json()["initialPassword"] is not None
    (create,) = fake_casdoor.calls_named("create_user")
    assert create["email"] == "a@example.com"
    # 撤销后同邮箱再邀请：账号已存在，不再返回初始密码。
    await client.delete(f"/school/invitations/{first.json()['invitation']['id']}", headers=headers)
    second = await client.post("/school/invitations", headers=headers, json={"email": "a@example.com"})
    assert second.status_code == 201
    assert second.json()["initialPassword"] is None


async def test_invite_school_admin_role_allowed_for_admin(
    client: AsyncClient, mint_token: MintTokenFn, seeded_school_admin: User, fake_casdoor: FakeCasdoorAdmin
) -> None:
    response = await client.post(
        "/school/invitations",
        headers=_h(mint_token, seeded_school_admin),
        json={"email": "boss@example.com", "role": "school_admin"},
    )
    assert response.status_code == 201
    assert response.json()["invitation"]["role"] == "school_admin"


async def test_invite_validation_errors(
    client: AsyncClient, mint_token: MintTokenFn, seeded_school_admin: User, fake_casdoor: FakeCasdoorAdmin
) -> None:
    headers = _h(mint_token, seeded_school_admin)
    for body in ({"email": "not-an-email"}, {"email": "a@example.com", "role": "student"}, {}):
        response = await client.post("/school/invitations", headers=headers, json=body)
        assert response.status_code == 422
        assert response.json()["code"] == "validation_failed"
    assert fake_casdoor.calls == []


async def test_invite_without_casdoor_credentials_is_503_and_writes_nothing(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_school_admin: User,
) -> None:
    app.dependency_overrides[get_casdoor_admin] = lambda: UnconfiguredCasdoorAdmin()
    try:
        response = await client.post(
            "/school/invitations",
            headers=_h(mint_token, seeded_school_admin),
            json={"email": "a@example.com"},
        )
    finally:
        app.dependency_overrides.pop(get_casdoor_admin, None)
    assert response.status_code == 503
    assert response.json()["code"] == "casdoor_admin_unavailable"
    async with session_factory() as session:
        assert (await session.execute(select(Invitation))).first() is None
        assert (await session.execute(select(AuditLog))).first() is None


async def test_invitations_cross_tenant_isolation(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
    fake_casdoor: FakeCasdoorAdmin,
) -> None:
    other_admin = await _add_user(
        session_factory, seeded_teacher.other_tenant, key="other-admin", role=MembershipRole.SCHOOL_ADMIN
    )
    other_headers = _h(mint_token, other_admin)
    theirs = await client.post("/school/invitations", headers=other_headers, json={"email": "x@example.com"})
    inv_id = theirs.json()["invitation"]["id"]

    mine = _h(mint_token, seeded_school_admin)
    assert (await client.get("/school/invitations?status=all", headers=mine)).json()["items"] == []
    gone = await client.delete(f"/school/invitations/{inv_id}", headers=mine)
    assert gone.status_code == 404
    assert gone.json()["code"] == "invitation_not_found"
    # 对方成员也不可见、不可停用。
    assert all(
        i["email"] != "other-admin@example.com"
        for i in (await client.get("/school/members", headers=mine)).json()["items"]
    )
    assert (await client.post(f"/school/members/{other_admin.id}/disable", headers=mine)).status_code == 404
    # 对方的邀请仍是 pending。
    async with session_factory() as session:
        row = await session.get(Invitation, UUID(inv_id))
        assert row is not None
        assert row.status is InvitationStatus.PENDING


async def test_accepted_invitation_via_exchange_joins_school(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
    fake_casdoor: FakeCasdoorAdmin,
    patched_auth: dict[str, Any],  # noqa: F811
) -> None:
    headers = _h(mint_token, seeded_school_admin)
    created = await client.post("/school/invitations", headers=headers, json={"email": "Fresh@Example.com"})
    assert created.status_code == 201
    [call] = fake_casdoor.calls_named("create_user")
    assert call["email"] == "fresh@example.com"
    # 终审 I1：接受只认邀请时存下的 Casdoor 账号 id（= 登录 token 的 sub），不按邮箱。
    invited_casdoor_id = fake_casdoor.users[(call["organization"], call["username"])]["id"]

    patched_auth["claims"] = _claims(invited_casdoor_id, "Fresh@Example.com")
    exchange = await client.post("/auth/exchange", json=_EXCHANGE_BODY)
    assert exchange.status_code == 200, exchange.text
    assert [(t["tenantId"], t["role"]) for t in exchange.json()["tenants"]] == [
        (str(seeded_teacher.home_tenant.id), "teacher")
    ]

    members = (await client.get("/school/members", headers=headers)).json()["items"]
    assert "fresh@example.com" in {(m["email"] or "").lower() for m in members}
    listed = (await client.get("/school/invitations?status=all", headers=headers)).json()["items"]
    assert [i["status"] for i in listed] == ["accepted"]


async def _ownership(factory: SessionFactory) -> tuple[Any, Any, Any]:
    """数据归属列快照：题目 / 试卷 / 原卷的 ``created_by``。"""
    async with factory() as session:
        questions = sorted((await session.execute(select(Question.id, Question.created_by))).all(), key=str)
        papers = sorted((await session.execute(select(Paper.id, Paper.created_by))).all(), key=str)
        documents = sorted((await session.execute(select(Document.id, Document.created_by))).all(), key=str)
    return papers, documents, questions


# ── 停用 / 启用 ────────────────────────────────────────────────────────


async def test_disable_blocks_next_request_keeps_data_and_can_reenable(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
    seeded_questions: Any,
) -> None:
    teacher = seeded_teacher.user
    tenant = seeded_teacher.home_tenant
    async with session_factory() as session:
        session.add(
            Paper(tenant_id=tenant.id, title="我的卷", subtitle="", settings={}, created_by=teacher.id)
        )
        await session.commit()
    ownership_before = await _ownership(session_factory)
    assert ownership_before[2]  # 有题目
    teacher_headers = _h(mint_token, teacher)
    assert (await client.get("/classes", headers=teacher_headers)).status_code == 200
    admin_headers = _h(mint_token, seeded_school_admin)

    disabled = await client.post(f"/school/members/{teacher.id}/disable", headers=admin_headers)
    assert disabled.status_code == 200
    assert disabled.json() == {"userId": str(teacher.id), "status": "disabled"}

    blocked = await client.get("/classes", headers=teacher_headers)
    assert blocked.status_code == 403
    assert blocked.json()["code"] == "forbidden"  # A2：无可用成员关系 → 与「尚未加入空间」同一 403

    async with session_factory() as session:
        assert (await session.execute(select(Paper.created_by))).scalar_one() == teacher.id
        member = await session.get(TenantMember, (tenant.id, teacher.id))
        assert member is not None
        assert member.status is MembershipStatus.DISABLED
        assert (await session.get(User, teacher.id)).status is UserStatus.ACTIVE  # type: ignore[union-attr]
    assert await _ownership(session_factory) == ownership_before

    # 再次停用幂等，不重复记审计；启用后恢复。
    await client.post(f"/school/members/{teacher.id}/disable", headers=admin_headers)
    enabled = await client.post(f"/school/members/{teacher.id}/enable", headers=admin_headers)
    assert enabled.json()["status"] == "active"
    assert (await client.get("/classes", headers=teacher_headers)).status_code == 200

    async with session_factory() as session:
        actions = (
            (await session.execute(select(AuditLog.action).order_by(AuditLog.created_at))).scalars().all()
        )
    # 顺序无关比较：Windows 时钟粒度粗，同一刻写下的几行 created_at 可能相同，按它排序不稳定。
    assert sorted(actions) == ["member.disable", "member.enable"]


async def test_cannot_disable_self(
    client: AsyncClient, mint_token: MintTokenFn, seeded_school_admin: User
) -> None:
    own = await client.post(
        f"/school/members/{seeded_school_admin.id}/disable", headers=_h(mint_token, seeded_school_admin)
    )
    assert own.status_code == 409
    assert own.json()["code"] == "cannot_disable_self"


async def test_can_disable_another_admin_while_one_remains(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
) -> None:
    second = await _add_user(
        session_factory, seeded_teacher.home_tenant, key="admin2", role=MembershipRole.SCHOOL_ADMIN
    )
    ok = await client.post(
        f"/school/members/{second.id}/disable", headers=_h(mint_token, seeded_school_admin)
    )
    assert ok.status_code == 200
    # 被停用的管理员下一个请求即被拦；剩下的唯一管理员不能停用自己。
    assert (await client.get("/school/members", headers=_h(mint_token, second))).status_code == 403
    last = await client.post(
        f"/school/members/{seeded_school_admin.id}/disable", headers=_h(mint_token, seeded_school_admin)
    )
    assert last.status_code == 409


async def test_last_admin_guard_counts_only_active_admins(
    session_factory: SessionFactory, seeded_teacher: SeededTeacher, seeded_school_admin: User
) -> None:
    """仓库层：目标是唯一可用管理员 → 其余可用管理员数为 0（路由据此抛 ``last_school_admin``）。

    经 API 不可达：能调用停用端点的必然是另一位可用管理员，调用者自己已算一位；调用者停用自己则先被
    ``cannot_disable_self`` 拦下。所以规则由仓库计数 + 下面的路由单测钉住。
    """
    from jianti_adapters.school.members_repository import SqlSchoolMembersRepository

    await _add_user(
        session_factory,
        seeded_teacher.home_tenant,
        key="admin-off",
        role=MembershipRole.SCHOOL_ADMIN,
        status=MembershipStatus.DISABLED,
    )
    async with session_factory() as session:
        repo = SqlSchoolMembersRepository(session)
        assert (
            await repo.count_active_admins(seeded_teacher.home_tenant.id, excluding=seeded_school_admin.id)
            == 0
        )
        assert await repo.count_active_admins(seeded_teacher.home_tenant.id) == 1


async def test_last_school_admin_error_raised_by_route_helper(
    session_factory: SessionFactory, seeded_teacher: SeededTeacher, seeded_school_admin: User
) -> None:
    """直接以「非管理员成员上下文」调用内部函数，证明规则本身会抛类型化 409。"""
    from jianti_api.routers.school_members import _change_member_status
    from jianti_core.errors import LastSchoolAdminError
    from jianti_core.types import Role, TenantContext

    ctx = TenantContext(tenant_id=seeded_teacher.home_tenant.id, role=Role.SCHOOL_ADMIN, user_id=uuid4())
    async with session_factory() as session:
        with pytest.raises(LastSchoolAdminError) as excinfo:
            await _change_member_status(
                seeded_school_admin.id, target=MembershipStatus.DISABLED, ctx=ctx, session=session
            )
    assert excinfo.value.status == 409
    assert excinfo.value.code == "last_school_admin"


async def test_disable_unknown_or_student_member_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_school_admin: User,
    seeded_student: Any,
) -> None:
    headers = _h(mint_token, seeded_school_admin)
    assert (await client.post(f"/school/members/{uuid4()}/disable", headers=headers)).status_code == 404
    assert (
        await client.post(f"/school/members/{seeded_student.user.id}/disable", headers=headers)
    ).status_code == 404


# ── 班级任教 ───────────────────────────────────────────────────────────


async def test_replace_class_teachers_sets_head_and_replaces_set(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
    seeded_second_teacher: User,
) -> None:
    klass = await _add_class(session_factory, seeded_teacher.home_tenant)
    headers = _h(mint_token, seeded_school_admin)
    t1, t2 = seeded_teacher.user, seeded_second_teacher

    first = await client.put(
        f"/school/classes/{klass.id}/teachers",
        headers=headers,
        json={
            "headTeacherId": str(t1.id),
            "teachers": [{"userId": str(t1.id), "role": "lead"}, {"userId": str(t2.id), "role": "assistant"}],
        },
    )
    assert first.status_code == 200, first.text
    assert first.json()["headTeacherId"] == str(t1.id)
    assert {(t["userId"], t["role"]) for t in first.json()["teachers"]} == {
        (str(t1.id), "lead"),
        (str(t2.id), "assistant"),
    }

    second = await client.put(
        f"/school/classes/{klass.id}/teachers",
        headers=headers,
        json={"teachers": [{"userId": str(t2.id), "role": "lead"}]},
    )
    assert second.status_code == 200
    assert second.json()["headTeacherId"] is None
    async with session_factory() as session:
        rows = [
            tuple(r) for r in (await session.execute(select(ClassTeacher.user_id, ClassTeacher.role))).all()
        ]
        assert rows == [(t2.id, ClassTeacherRole.LEAD)]
        assert (await session.get(TeachingClass, klass.id)).head_teacher_id is None  # type: ignore[union-attr]

    members = (await client.get("/school/members?role=teacher", headers=headers)).json()["items"]
    by_email = {m["email"]: m for m in members}
    assert by_email["teacher2@example.com"]["classes"][0]["isHead"] is False
    assert by_email["teacher@example.com"]["classes"] == []


async def test_replace_class_teachers_validation(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
    seeded_second_teacher: User,
) -> None:
    tenant = seeded_teacher.home_tenant
    klass = await _add_class(session_factory, tenant)
    disabled = await _add_user(session_factory, tenant, key="off", status=MembershipStatus.DISABLED)
    foreign = await _add_user(session_factory, seeded_teacher.other_tenant, key="foreign")
    admin_member = seeded_school_admin  # 校管不是「教师成员」
    headers = _h(mint_token, seeded_school_admin)
    url = f"/school/classes/{klass.id}/teachers"
    lead = {"userId": str(seeded_teacher.user.id), "role": "lead"}

    async def put(body: dict[str, Any]) -> Any:
        return await client.put(url, headers=headers, json=body)

    bad_bodies: list[dict[str, Any]] = [
        {"teachers": []},  # 没有 lead
        {"teachers": [{"userId": str(seeded_teacher.user.id), "role": "assistant"}]},  # 没有 lead
        {"teachers": [lead, lead]},  # 重复
        {"teachers": [lead, {"userId": str(disabled.id), "role": "assistant"}]},  # 已停用
        {"teachers": [lead, {"userId": str(foreign.id), "role": "assistant"}]},  # 别校
        {"teachers": [lead, {"userId": str(admin_member.id), "role": "assistant"}]},  # 管理员非教师成员
        {"teachers": [lead, {"userId": str(uuid4()), "role": "assistant"}]},  # 不存在
        {"headTeacherId": str(disabled.id), "teachers": [lead]},  # 班主任必须可用教师
    ]
    for bad in bad_bodies:
        response = await put(bad)
        assert response.status_code == 422, bad
        assert response.json()["code"] == "class_teachers_invalid"

    assert (
        await put({"teachers": [{"userId": str(seeded_teacher.user.id), "role": "boss"}]})
    ).status_code == 422
    # 全部失败：任教表没被改动。
    async with session_factory() as session:
        assert (await session.execute(select(ClassTeacher))).first() is None


async def test_replace_class_teachers_cross_tenant_class_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
) -> None:
    foreign_class = await _add_class(session_factory, seeded_teacher.other_tenant, name="他校班")
    headers = _h(mint_token, seeded_school_admin)
    body = {"teachers": [{"userId": str(seeded_teacher.user.id), "role": "lead"}]}
    for class_id in (foreign_class.id, uuid4()):
        response = await client.put(f"/school/classes/{class_id}/teachers", headers=headers, json=body)
        assert response.status_code == 404
