"""阶段 14 A2：停用强制（R1/R2）——租户停用/软删除、用户停用、运营用户停用，在下一个请求即失效。

停用只是状态翻转，数据行原样保留。``/auth/exchange``、``/auth/refresh`` 的 upsert 是 Postgres
方言 SQL，SQLite 跑不了，这里把 ``upsert_user`` 换成"读本地行"的替身，其余（同口径的停用判断）走真实代码。
"""

from __future__ import annotations

from typing import Any

import pytest
from httpx import AsyncClient, Response
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.auth.membership import SqlMembershipPort
from jianti_adapters.auth.oidc import TokenResponse
from jianti_adapters.auth.sync import get_user_by_casdoor_id
from jianti_adapters.db.enums import (
    MembershipRole,
    MembershipStatus,
    TenantStatus,
    UserPool,
    UserStatus,
)
from jianti_adapters.db.models.identity import Tenant, TenantMember, User
from jianti_api.routers import auth as auth_router
from jianti_core.time import now
from tests.api.conftest import OPS_AUD, OPS_ORG, MintTokenFn, SeededTeacher

SessionFactory = async_sessionmaker[AsyncSession]


def _headers(token: str, tenant_id: object | None = None) -> dict[str, str]:
    headers = {"Authorization": f"Bearer {token}"}
    if tenant_id is not None:
        headers["X-Tenant-Id"] = str(tenant_id)
    return headers


async def _set_tenant(
    factory: SessionFactory, tenant: Tenant, *, disabled: bool = False, deleted: bool = False
) -> None:
    async with factory() as session:
        values: dict[str, Any] = {}
        if disabled or deleted:
            values["status"] = TenantStatus.DISABLED
        if deleted:
            values["deleted_at"] = now()
        await session.execute(update(Tenant).where(Tenant.id == tenant.id).values(**values))
        await session.commit()


async def _disable_user(factory: SessionFactory, user: User) -> None:
    async with factory() as session:
        await session.execute(update(User).where(User.id == user.id).values(status=UserStatus.DISABLED))
        await session.commit()


async def _join_other_tenant(factory: SessionFactory, seeded: SeededTeacher) -> None:
    """让教师同时是 home 与 other 两个租户的成员。"""
    async with factory() as session:
        session.add(
            TenantMember(
                tenant_id=seeded.other_tenant.id,
                user_id=seeded.user.id,
                role=MembershipRole.TEACHER,
                status=MembershipStatus.ACTIVE,
            )
        )
        await session.commit()


async def _count_members(factory: SessionFactory) -> int:
    async with factory() as session:
        return (await session.execute(select(func.count()).select_from(TenantMember))).scalar_one()


async def test_active_tenant_serves_business_request(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    assert (await client.get("/classes", headers=_headers(token))).status_code == 200


async def test_disabled_tenant_blocks_next_request_but_keeps_rows(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: SessionFactory,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    assert (await client.get("/classes", headers=_headers(token))).status_code == 200

    await _set_tenant(session_factory, seeded_teacher.home_tenant, disabled=True)

    response = await client.get("/classes", headers=_headers(token))
    assert response.status_code == 403
    assert response.json()["code"] == "tenant_disabled"
    explicit = await client.get("/classes", headers=_headers(token, seeded_teacher.home_tenant.id))
    assert explicit.status_code == 403
    assert explicit.json()["code"] == "tenant_disabled"
    assert await _count_members(session_factory) == 1  # 数据行仍在


async def test_soft_deleted_tenant_blocks_even_if_status_active(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: SessionFactory,
) -> None:
    async with session_factory() as session:
        await session.execute(
            update(Tenant).where(Tenant.id == seeded_teacher.home_tenant.id).values(deleted_at=now())
        )
        await session.commit()
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get("/classes", headers=_headers(token))
    assert response.status_code == 403
    assert response.json()["code"] == "tenant_disabled"


async def test_one_tenant_disabled_other_active_user_still_works(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: SessionFactory,
) -> None:
    await _join_other_tenant(session_factory, seeded_teacher)
    await _set_tenant(session_factory, seeded_teacher.home_tenant, deleted=True)
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    assert (await client.get("/classes", headers=_headers(token))).status_code == 200
    ok = await client.get("/classes", headers=_headers(token, seeded_teacher.other_tenant.id))
    assert ok.status_code == 200
    blocked = await client.get("/classes", headers=_headers(token, seeded_teacher.home_tenant.id))
    assert blocked.status_code == 403
    assert blocked.json()["code"] == "tenant_disabled"
    me = await client.get("/auth/me", headers=_headers(token))
    assert [t["tenantId"] for t in me.json()["tenants"]] == [str(seeded_teacher.other_tenant.id)]


async def test_disabled_tenant_id_of_non_member_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: SessionFactory,
) -> None:
    await _set_tenant(session_factory, seeded_teacher.other_tenant, disabled=True)
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get("/classes", headers=_headers(token, seeded_teacher.other_tenant.id))
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_cross_tenant_still_404_when_active(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get("/classes", headers=_headers(token, seeded_teacher.other_tenant.id))
    assert response.status_code == 404


async def test_no_membership_at_all_is_still_plain_forbidden(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: SessionFactory,
) -> None:
    async with session_factory() as session:
        session.add(
            User(casdoor_id="u-orphan", display_name="孤儿", pool=UserPool.BIZ, status=UserStatus.ACTIVE)
        )
        await session.commit()
    response = await client.get("/classes", headers=_headers(mint_token(sub="u-orphan")))
    assert response.status_code == 403
    assert response.json()["code"] == "forbidden"


async def test_disabled_user_is_rejected(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: SessionFactory,
) -> None:
    await _disable_user(session_factory, seeded_teacher.user)
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    for path in ("/classes", "/auth/me"):
        response = await client.get(path, headers=_headers(token))
        assert response.status_code == 403
        assert response.json()["code"] == "account_disabled"


async def test_disabled_ops_user_gets_404_on_platform(
    client: AsyncClient, mint_token: MintTokenFn, session_factory: SessionFactory
) -> None:
    token = mint_token(sub="u-ops-admin", organization=OPS_ORG, audience=OPS_AUD)
    # 没有本地镜像行：仍放行。
    assert (await client.get("/platform/tenants", headers=_headers(token))).status_code == 200

    async with session_factory() as session:
        session.add(
            User(casdoor_id="u-ops-admin", display_name="运营", pool=UserPool.OPS, status=UserStatus.DISABLED)
        )
        await session.commit()
    response = await client.get("/platform/tenants", headers=_headers(token))
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_ops_user_with_active_row_still_allowed(
    client: AsyncClient, mint_token: MintTokenFn, session_factory: SessionFactory
) -> None:
    async with session_factory() as session:
        session.add(
            User(casdoor_id="u-ops-admin", display_name="运营", pool=UserPool.OPS, status=UserStatus.ACTIVE)
        )
        await session.commit()
    token = mint_token(sub="u-ops-admin", organization=OPS_ORG, audience=OPS_AUD)
    assert (await client.get("/platform/tenants", headers=_headers(token))).status_code == 200


async def test_membership_port_filters_disabled_and_deleted_tenants(
    session_factory: SessionFactory, seeded_teacher: SeededTeacher
) -> None:
    await _join_other_tenant(session_factory, seeded_teacher)
    async with session_factory() as session:
        assert len(await SqlMembershipPort(session).list_for_user(seeded_teacher.user.id)) == 2
    await _set_tenant(session_factory, seeded_teacher.other_tenant, disabled=True)
    async with session_factory() as session:
        port = SqlMembershipPort(session)
        listed = await port.list_for_user(seeded_teacher.user.id)
        assert [m.tenant_id for m in listed] == [seeded_teacher.home_tenant.id]
        blocked = await port.list_blocked_tenant_ids(seeded_teacher.user.id)
        assert blocked == {seeded_teacher.other_tenant.id}
    await _set_tenant(session_factory, seeded_teacher.home_tenant, deleted=True)
    async with session_factory() as session:
        assert list(await SqlMembershipPort(session).list_for_user(seeded_teacher.user.id)) == []


# --- /auth/exchange 与 /auth/refresh ---------------------------------------------------------


@pytest.fixture
def stub_oidc(monkeypatch: pytest.MonkeyPatch, mint_token: MintTokenFn) -> None:
    """换码/刷新直接返回教师的 token；upsert 替身只读本地行（SQLite 跑不了 pg upsert）。"""

    async def _exchange_code(app: object, **_: object) -> TokenResponse:
        return TokenResponse(
            access_token=mint_token(sub="u-teacher-demo"),
            expires_in=3600,
            refresh_token="r1",  # noqa: S106
            id_token=None,
        )

    async def _refresh_tokens(app: object, *, refresh_token: str) -> TokenResponse:
        return TokenResponse(
            access_token=mint_token(sub="u-teacher-demo"), expires_in=3600, refresh_token=None, id_token=None
        )

    async def _upsert(session: AsyncSession, claims: Any) -> User:
        user = await get_user_by_casdoor_id(session, claims.sub)
        assert user is not None
        return user

    monkeypatch.setattr(auth_router, "exchange_code", _exchange_code)
    monkeypatch.setattr(auth_router, "refresh_tokens", _refresh_tokens)
    monkeypatch.setattr(auth_router, "upsert_user", _upsert)
    monkeypatch.setattr(auth_router, "_require_configured_app", lambda app: None)


async def _exchange(client: AsyncClient) -> Response:
    body = {"app": "teacher", "code": "c", "codeVerifier": "v" * 43, "redirectUri": "http://test/cb"}
    return await client.post("/auth/exchange", json=body)


async def _refresh(client: AsyncClient) -> Response:
    client.cookies.set("jianti_refresh_teacher", "r0")
    return await client.post("/auth/refresh", json={"app": "teacher"})


@pytest.mark.usefixtures("stub_oidc")
async def test_exchange_lists_only_active_tenants(
    client: AsyncClient, seeded_teacher: SeededTeacher, session_factory: SessionFactory
) -> None:
    await _join_other_tenant(session_factory, seeded_teacher)
    await _set_tenant(session_factory, seeded_teacher.other_tenant, disabled=True)
    response = await _exchange(client)
    assert response.status_code == 200
    assert [t["tenantId"] for t in response.json()["tenants"]] == [str(seeded_teacher.home_tenant.id)]


@pytest.mark.usefixtures("stub_oidc")
async def test_exchange_and_refresh_reject_all_tenants_disabled(
    client: AsyncClient, seeded_teacher: SeededTeacher, session_factory: SessionFactory
) -> None:
    await _set_tenant(session_factory, seeded_teacher.home_tenant, disabled=True)
    for call in (_exchange, _refresh):
        response = await call(client)
        assert response.status_code == 403
        assert response.json()["code"] == "tenant_disabled"
        assert "set-cookie" not in response.headers


@pytest.mark.usefixtures("stub_oidc")
async def test_exchange_and_refresh_reject_disabled_user(
    client: AsyncClient, seeded_teacher: SeededTeacher, session_factory: SessionFactory
) -> None:
    await _disable_user(session_factory, seeded_teacher.user)
    for call in (_exchange, _refresh):
        response = await call(client)
        assert response.status_code == 403
        assert response.json()["code"] == "account_disabled"


@pytest.mark.usefixtures("stub_oidc")
async def test_refresh_succeeds_for_active_user(client: AsyncClient, seeded_teacher: SeededTeacher) -> None:
    assert (await _refresh(client)).status_code == 200
