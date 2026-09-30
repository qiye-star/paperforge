"""邀请服务（阶段 14 A4）：创建/撤销/过期/重复/未配置零写入，以及 ``/auth/exchange`` 自动入租户。

SQLite 内存库 + ``FakeCasdoorAdmin``。``upsert_user`` 是 Postgres 方言 SQL，SQLite 编译不了，
所以 exchange 用例把 ``jianti_api.routers.auth.upsert_user`` 换成同语义的 SQLite 版；真实
``ON CONFLICT`` 路径由 ``tests/integration/test_user_sync.py`` 覆盖。
"""

# ruff: noqa: S106  -- 测试里的假密码/假令牌

from __future__ import annotations

from datetime import timedelta

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.auth.casdoor_admin import FakeCasdoorAdmin, UnconfiguredCasdoorAdmin
from jianti_adapters.auth.claims import TokenClaims
from jianti_adapters.auth.oidc import TokenResponse
from jianti_adapters.auth.sync import get_user_by_casdoor_id
from jianti_adapters.db.enums import InvitationStatus, MembershipRole, MembershipStatus, UserPool, UserStatus
from jianti_adapters.db.models.identity import Invitation, TenantMember, User
from jianti_adapters.identity.invitations import InvitationCreated, InvitationService
from jianti_core.errors import (
    CasdoorAdminError,
    CasdoorAdminUnavailableError,
    InvitationExistsError,
    InvitationExpiredError,
    InvitationNotFoundError,
    InvitationNotPendingError,
)
from jianti_core.time import now
from jianti_domains.identity.invitations import hash_token
from jianti_domains.identity.ports import CasdoorAdminPort, CasdoorUserRef
from tests.api.conftest import SeededTeacher

ORG = "jianti-biz"
svc = InvitationService()


async def _create(
    session: AsyncSession,
    fake: CasdoorAdminPort | None,
    seeded: SeededTeacher,
    email: str = "New.Teacher@Example.com",
    role: MembershipRole = MembershipRole.TEACHER,
):
    return await svc.create(
        session,
        fake,
        tenant_id=seeded.home_tenant.id,
        email=email,
        role=role,
        invited_by=seeded.user.id,
        organization=ORG,
    )


async def test_create_lowercases_email_hashes_token_and_creates_casdoor_user(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> None:
    fake = FakeCasdoorAdmin()
    async with session_factory() as session:
        result = await _create(session, fake, seeded_teacher)
        await session.commit()

    inv = result.invitation
    assert inv.email == "new.teacher@example.com"
    assert inv.status is InvitationStatus.PENDING
    assert inv.token_hash == hash_token(result.token)
    assert result.token not in (inv.token_hash, "")
    assert inv.expires_at - inv.created_at > timedelta(days=6, hours=23)
    assert result.initial_password is not None
    assert len(result.initial_password) == 16
    (call,) = fake.calls_named("create_user")
    assert call["organization"] == ORG
    assert call["email"] == "new.teacher@example.com"
    assert call["password"] == result.initial_password
    assert call["username"].startswith("new.teacher-")
    assert inv.casdoor_id == fake.users[(ORG, call["username"])]["id"]

    # 初始密码绝不落库
    async with session_factory() as session:
        stored = (await session.execute(select(Invitation))).scalar_one()
        assert result.initial_password not in {
            str(getattr(stored, c.name)) for c in Invitation.__table__.columns
        }


async def test_create_reuses_existing_casdoor_user_without_password(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> None:
    fake = FakeCasdoorAdmin()
    existing = await fake.create_user(
        organization=ORG, username="amy", display_name="Amy", email="amy@example.com", password="x"
    )
    async with session_factory() as session:
        result = await _create(session, fake, seeded_teacher, email="Amy@Example.com")
        await session.commit()
    assert result.initial_password is None
    assert result.invitation.casdoor_id == existing.casdoor_id
    assert len(fake.calls_named("create_user")) == 1  # 只有上面预置的那次


async def test_duplicate_pending_is_409_but_expired_pending_can_be_reinvited(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> None:
    fake = FakeCasdoorAdmin()
    async with session_factory() as session:
        first = await _create(session, fake, seeded_teacher)
        await session.commit()
        with pytest.raises(InvitationExistsError) as info:
            await _create(session, fake, seeded_teacher, email="NEW.teacher@example.com")
        assert info.value.status == 409
        assert info.value.code == "invitation_exists"

        first.invitation.expires_at = now() - timedelta(minutes=1)
        await session.commit()
        second = await _create(session, fake, seeded_teacher)
        await session.commit()
        assert second.invitation.id != first.invitation.id
        await session.refresh(first.invitation)
        assert first.invitation.status is InvitationStatus.EXPIRED


async def test_unconfigured_casdoor_writes_nothing(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> None:
    for admin in (None, UnconfiguredCasdoorAdmin()):
        async with session_factory() as session:
            with pytest.raises(CasdoorAdminUnavailableError) as info:
                await _create(session, admin, seeded_teacher)
            assert info.value.status == 503
            await session.commit()
    async with session_factory() as session:
        assert (await session.execute(select(Invitation))).first() is None


async def test_casdoor_failure_writes_nothing(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> None:
    from jianti_core.errors import CasdoorAdminError

    fake = FakeCasdoorAdmin(fail_with=CasdoorAdminError())
    async with session_factory() as session:
        with pytest.raises(CasdoorAdminError):
            await _create(session, fake, seeded_teacher)
        await session.commit()
    async with session_factory() as session:
        assert (await session.execute(select(Invitation))).first() is None


async def test_revoke_is_tenant_scoped_and_one_way(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> None:
    fake = FakeCasdoorAdmin()
    async with session_factory() as session:
        created = await _create(session, fake, seeded_teacher)
        await session.commit()
        inv_id = created.invitation.id

        with pytest.raises(InvitationNotFoundError):  # 别的租户看不到
            await svc.revoke(session, tenant_id=seeded_teacher.other_tenant.id, invitation_id=inv_id)

        revoked = await svc.revoke(session, tenant_id=seeded_teacher.home_tenant.id, invitation_id=inv_id)
        assert revoked.status is InvitationStatus.REVOKED
        with pytest.raises(InvitationNotPendingError):
            await svc.revoke(session, tenant_id=seeded_teacher.home_tenant.id, invitation_id=inv_id)
        await session.commit()

        # 撤销后可以重新邀请同一邮箱
        again = await _create(session, fake, seeded_teacher)
        assert again.invitation.status is InvitationStatus.PENDING


async def test_revoke_overdue_marks_expired_and_raises(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> None:
    fake = FakeCasdoorAdmin()
    async with session_factory() as session:
        created = await _create(session, fake, seeded_teacher)
        created.invitation.expires_at = now() - timedelta(seconds=1)
        await session.commit()
        with pytest.raises(InvitationExpiredError):
            await svc.revoke(
                session, tenant_id=seeded_teacher.home_tenant.id, invitation_id=created.invitation.id
            )
    async with session_factory() as session:
        row = (await session.execute(select(Invitation))).scalar_one()
        assert row.status is InvitationStatus.EXPIRED


async def test_list_for_tenant_is_scoped_and_expires_stale(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> None:
    fake = FakeCasdoorAdmin()
    async with session_factory() as session:
        a = await _create(session, fake, seeded_teacher, email="a@example.com")
        await _create(session, fake, seeded_teacher, email="b@example.com")
        await svc.create(
            session,
            fake,
            tenant_id=seeded_teacher.other_tenant.id,
            email="c@example.com",
            role=MembershipRole.TEACHER,
            invited_by=None,
            organization=ORG,
        )
        a.invitation.expires_at = now() - timedelta(seconds=1)
        await session.commit()

        rows = await svc.list_for_tenant(session, tenant_id=seeded_teacher.home_tenant.id)
        assert {r.email: r.status for r in rows} == {
            "a@example.com": InvitationStatus.EXPIRED,
            "b@example.com": InvitationStatus.PENDING,
        }
        pending = await svc.list_for_tenant(
            session, tenant_id=seeded_teacher.home_tenant.id, status=InvitationStatus.PENDING
        )
        assert [r.email for r in pending] == ["b@example.com"]


# ── accept_pending_for_user ──────────────────────────────────────────


async def _new_user(
    session: AsyncSession, *, casdoor_id: str, email: str | None, pool: UserPool = UserPool.BIZ
):
    user = User(casdoor_id=casdoor_id, email=email, display_name="x", pool=pool, status=UserStatus.ACTIVE)
    session.add(user)
    await session.flush()
    return user


async def test_accept_matches_by_stored_casdoor_id_and_adds_member(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> None:
    fake = FakeCasdoorAdmin()
    async with session_factory() as session:
        created = await _create(session, fake, seeded_teacher, role=MembershipRole.SCHOOL_ADMIN)
        assert created.invitation.casdoor_id
        user = await _new_user(
            session, casdoor_id=created.invitation.casdoor_id, email="NEW.TEACHER@example.COM"
        )
        accepted = await svc.accept_pending_for_user(session, user)
        await session.commit()
        assert [i.id for i in accepted] == [created.invitation.id]

    async with session_factory() as session:
        member = await session.get(TenantMember, (seeded_teacher.home_tenant.id, user.id))
        assert member is not None
        assert (member.role, member.status) == (MembershipRole.SCHOOL_ADMIN, MembershipStatus.ACTIVE)
        inv = (await session.execute(select(Invitation))).scalar_one()
        assert inv.status is InvitationStatus.ACCEPTED
        assert inv.accepted_user_id == user.id
        assert inv.accepted_at is not None
        # 幂等：再登录一次不再接受任何东西
        assert await svc.accept_pending_for_user(session, user) == []


async def test_accept_does_not_admit_a_different_account_with_the_same_email(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> None:
    """终审 I1：业务池用户把 Casdoor 资料邮箱改成被邀请人的地址，不能因此成为那所学校的校管。"""
    fake = FakeCasdoorAdmin()
    async with session_factory() as session:
        created = await _create(session, fake, seeded_teacher, role=MembershipRole.SCHOOL_ADMIN)
        intruder = await _new_user(session, casdoor_id="someone-else", email="NEW.TEACHER@example.COM")
        assert await svc.accept_pending_for_user(session, intruder) == []
        await session.commit()
        assert await session.get(TenantMember, (seeded_teacher.home_tenant.id, intruder.id)) is None
        await session.refresh(created.invitation)
        assert created.invitation.status is InvitationStatus.PENDING


async def test_accept_matches_by_casdoor_id_even_with_different_email(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> None:
    fake = FakeCasdoorAdmin()
    async with session_factory() as session:
        created = await _create(session, fake, seeded_teacher)
        user = await _new_user(session, casdoor_id=created.invitation.casdoor_id or "", email="other@x.cn")
        assert len(await svc.accept_pending_for_user(session, user)) == 1


async def test_create_without_resolvable_casdoor_id_fails_before_writing(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> None:
    """按邮箱找到了已有账号却拿不到 id：类型化 502，不写一条只能按邮箱接受的邀请。"""

    class NoIdCasdoorAdmin(FakeCasdoorAdmin):
        async def find_user_by_email(self, organization: str, email: str) -> CasdoorUserRef | None:
            return CasdoorUserRef(casdoor_id="", username="ghost")

    async with session_factory() as session:
        with pytest.raises(CasdoorAdminError) as info:
            await _create(session, NoIdCasdoorAdmin(), seeded_teacher)
        assert info.value.code == "casdoor_admin_failed"
        await session.rollback()
        assert (await session.execute(select(Invitation))).first() is None


def test_invitation_created_repr_hides_the_initial_password() -> None:
    created = InvitationCreated(
        invitation=Invitation(email="x@example.com"),
        token="tok",
        initial_password="Sup3r-Secret-Pw!",
        casdoor_username="x",
    )
    assert "Sup3r-Secret-Pw!" not in repr(created)


async def test_accept_skips_expired_revoked_and_ops_pool(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> None:
    fake = FakeCasdoorAdmin()
    async with session_factory() as session:
        expired = await _create(session, fake, seeded_teacher, email="e@x.cn")
        expired.invitation.expires_at = now() - timedelta(seconds=1)
        revoked = await _create(session, fake, seeded_teacher, email="r@x.cn")
        await svc.revoke(
            session, tenant_id=seeded_teacher.home_tenant.id, invitation_id=revoked.invitation.id
        )
        ops_inv = await _create(session, fake, seeded_teacher, email="o@x.cn")
        await session.commit()

        u_exp = await _new_user(session, casdoor_id=expired.invitation.casdoor_id or "", email="e@x.cn")
        u_rev = await _new_user(session, casdoor_id=revoked.invitation.casdoor_id or "", email="r@x.cn")
        u_ops = await _new_user(
            session, casdoor_id=ops_inv.invitation.casdoor_id or "", email="o@x.cn", pool=UserPool.OPS
        )
        assert await svc.accept_pending_for_user(session, u_exp) == []
        assert await svc.accept_pending_for_user(session, u_rev) == []
        assert await svc.accept_pending_for_user(session, u_ops) == []
        await session.refresh(expired.invitation)
        await session.refresh(ops_inv.invitation)
        assert expired.invitation.status is InvitationStatus.EXPIRED
        assert ops_inv.invitation.status is InvitationStatus.PENDING
        assert await session.get(TenantMember, (seeded_teacher.home_tenant.id, u_exp.id)) is None


async def test_accept_keeps_active_role_and_disabled_status(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> None:
    fake = FakeCasdoorAdmin()
    # seeded_teacher 在 Casdoor 里已有账号：邀请按邮箱找到它、存下它的 id（I1：接受只认这个 id）。
    fake.users[(ORG, "teacher-demo")] = {
        "id": seeded_teacher.user.casdoor_id,
        "email": "teacher@example.com",
        "display_name": "示例教师",
        "forbidden": False,
    }
    async with session_factory() as session:
        await _create(
            session, fake, seeded_teacher, email="teacher@example.com", role=MembershipRole.SCHOOL_ADMIN
        )
        # seeded_teacher 已是 home_tenant 的 active teacher：不被邀请升权
        await svc.accept_pending_for_user(session, seeded_teacher.user)
        member = await session.get(TenantMember, (seeded_teacher.home_tenant.id, seeded_teacher.user.id))
        assert member is not None
        assert member.role is MembershipRole.TEACHER

        # 已停用的成员：邀请被消耗，但仍保持停用
        member.status = MembershipStatus.DISABLED
        await _create(session, fake, seeded_teacher, email="teacher@example.com")
        await svc.accept_pending_for_user(session, seeded_teacher.user)
        await session.refresh(member)
        assert member.status is MembershipStatus.DISABLED


# ── /auth/exchange 与 /auth/refresh 钩子 ─────────────────────────────


@pytest.fixture
def patched_auth(monkeypatch: pytest.MonkeyPatch):
    """把 exchange_code / verify_token / upsert_user 换成免网络、免 PG 方言的版本。"""
    import jianti_api.routers.auth as auth_router

    holder: dict[str, TokenClaims] = {}

    async def fake_exchange_code(app, *, code, code_verifier, redirect_uri):
        return TokenResponse(access_token="at", expires_in=3600, refresh_token="rt", id_token=None)

    async def fake_refresh_tokens(app, *, refresh_token):
        return TokenResponse(access_token="at", expires_in=3600, refresh_token=None, id_token=None)

    async def fake_verify_token(token):
        return holder["claims"]

    async def fake_upsert_user(session, claims):
        user = await get_user_by_casdoor_id(session, claims.sub)
        if user is None:
            user = User(
                casdoor_id=claims.sub,
                email=claims.email,
                display_name=claims.resolved_display_name,
                pool=UserPool.BIZ,
                status=UserStatus.ACTIVE,
            )
            session.add(user)
        else:
            user.email = claims.email
        await session.flush()
        return user

    monkeypatch.setattr(auth_router, "exchange_code", fake_exchange_code)
    monkeypatch.setattr(auth_router, "refresh_tokens", fake_refresh_tokens)
    monkeypatch.setattr(auth_router, "verify_token", fake_verify_token)
    monkeypatch.setattr(auth_router, "upsert_user", fake_upsert_user)
    return holder


def _claims(sub: str, email: str) -> TokenClaims:
    stamp = int(now().timestamp())
    return TokenClaims.model_validate(
        {"sub": sub, "iss": "x", "exp": stamp + 3600, "iat": stamp, "owner": ORG, "email": email, "name": sub}
    )


_EXCHANGE_BODY = {
    "app": "teacher",
    "code": "c",
    "codeVerifier": "v",
    "redirectUri": "http://localhost/callback",
}


async def test_exchange_auto_joins_invited_tenant(
    client: AsyncClient,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    patched_auth: dict[str, TokenClaims],
) -> None:
    fake = FakeCasdoorAdmin()
    async with session_factory() as session:
        created = await _create(session, fake, seeded_teacher, email="fresh@example.com")
        await session.commit()

    patched_auth["claims"] = _claims(created.invitation.casdoor_id or "sub-x", "Fresh@Example.com")
    response = await client.post("/auth/exchange", json=_EXCHANGE_BODY)
    assert response.status_code == 200, response.text
    body = response.json()
    assert [t["tenantId"] for t in body["tenants"]] == [str(seeded_teacher.home_tenant.id)]
    assert body["tenants"][0]["role"] == "teacher"

    async with session_factory() as session:
        inv = (await session.execute(select(Invitation))).scalar_one()
        assert inv.status is InvitationStatus.ACCEPTED


async def test_exchange_without_invitation_has_no_tenants(
    client: AsyncClient, patched_auth: dict[str, TokenClaims], seeded_teacher: SeededTeacher
) -> None:
    patched_auth["claims"] = _claims("stranger", "stranger@example.com")
    response = await client.post("/auth/exchange", json=_EXCHANGE_BODY)
    assert response.status_code == 200
    assert response.json()["tenants"] == []


async def test_refresh_also_accepts_pending_invitation(
    client: AsyncClient,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    patched_auth: dict[str, TokenClaims],
) -> None:
    patched_auth["claims"] = _claims("late-joiner", "late@example.com")
    assert (await client.post("/auth/exchange", json=_EXCHANGE_BODY)).json()["tenants"] == []

    fake = FakeCasdoorAdmin()
    fake.users[(ORG, "late-joiner")] = {
        "id": "late-joiner",
        "email": "late@example.com",
        "display_name": "late",
        "forbidden": False,
    }
    async with session_factory() as session:
        created = await _create(session, fake, seeded_teacher, email="late@example.com")
        await session.commit()
    assert created.invitation.casdoor_id == "late-joiner"

    client.cookies.set("jianti_refresh_teacher", "rt")
    response = await client.post("/auth/refresh", json={"app": "teacher"})
    assert response.status_code == 200, response.text

    async with session_factory() as session:
        user = await get_user_by_casdoor_id(session, "late-joiner")
        assert user is not None
        member = await session.get(TenantMember, (seeded_teacher.home_tenant.id, user.id))
        assert member is not None
        assert member.status is MembershipStatus.ACTIVE
