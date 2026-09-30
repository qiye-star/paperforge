"""阶段 14 B2：``/platform/users`` 目录、停用/启用、Casdoor 同步（尽力而为）与审计。"""

from __future__ import annotations

from collections.abc import AsyncIterator
from uuid import uuid4

import pytest
import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.auth.casdoor_admin import FakeCasdoorAdmin
from jianti_adapters.db.enums import MembershipRole, MembershipStatus, UserPool, UserStatus
from jianti_adapters.db.models.identity import AuditLog, TenantMember, User
from jianti_api.deps import get_casdoor_admin
from jianti_api.main import app
from jianti_core.errors import CasdoorAdminError
from jianti_core.types import PLATFORM_TENANT_ID
from tests.api.conftest import BIZ_ORG, OPS_AUD, OPS_ORG, MintTokenFn, SeededTeacher

SessionFactory = async_sessionmaker[AsyncSession]

OPS_SUB = "u-ops-admin"


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def _ops(mint_token: MintTokenFn) -> dict[str, str]:
    return _auth(mint_token(sub=OPS_SUB, organization=OPS_ORG, audience=OPS_AUD))


@pytest_asyncio.fixture(loop_scope="session")
async def fake_casdoor() -> AsyncIterator[FakeCasdoorAdmin]:
    fake = FakeCasdoorAdmin()
    app.dependency_overrides[get_casdoor_admin] = lambda: fake
    yield fake
    app.dependency_overrides.pop(get_casdoor_admin, None)


@pytest_asyncio.fixture(loop_scope="session")
async def ops_user(session_factory: SessionFactory) -> User:
    async with session_factory() as session:
        user = User(
            casdoor_id=OPS_SUB,
            email="ops@example.com",
            display_name="运营甲",
            pool=UserPool.OPS,
            status=UserStatus.ACTIVE,
        )
        session.add(user)
        await session.commit()
        return user


async def _add_teacher(factory: SessionFactory, seeded: SeededTeacher, n: int) -> User:
    async with factory() as session:
        user = User(
            casdoor_id=f"u-extra-{n}",
            email=f"extra{n}@example.com",
            display_name=f"教师{n:02d}",
            pool=UserPool.BIZ,
            status=UserStatus.ACTIVE,
        )
        session.add(user)
        await session.flush()
        session.add(
            TenantMember(
                tenant_id=seeded.other_tenant.id,
                user_id=user.id,
                role=MembershipRole.TEACHER,
                status=MembershipStatus.ACTIVE,
            )
        )
        await session.commit()
        return user


async def test_business_token_gets_404(client: AsyncClient, mint_token: MintTokenFn) -> None:
    headers = _auth(mint_token(organization=BIZ_ORG, audience="jianti-teacher"))
    assert (await client.get("/platform/users", headers=headers)).status_code == 404
    response = await client.post(f"/platform/users/{uuid4()}/disable", headers=headers)
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_list_shape_and_memberships(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, ops_user: User
) -> None:
    response = await client.get("/platform/users", headers=_ops(mint_token))
    assert response.status_code == 200
    body = response.json()
    assert body["pagination"]["total"] == 2
    row = next(i for i in body["items"] if i["casdoorId"] == "u-teacher-demo")
    assert set(row) == {
        "id",
        "casdoorId",
        "email",
        "displayName",
        "pool",
        "status",
        "createdAt",
        "memberships",
    }
    assert row["pool"] == "biz"
    assert row["memberships"] == [
        {
            "tenantId": str(seeded_teacher.home_tenant.id),
            "tenantName": "示例一中",
            "role": "teacher",
            "status": "active",
        }
    ]
    ops_row = next(i for i in body["items"] if i["casdoorId"] == OPS_SUB)
    assert ops_row["memberships"] == []


async def test_filters_and_pagination(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    ops_user: User,
    session_factory: SessionFactory,
) -> None:
    for n in range(1, 4):
        await _add_teacher(session_factory, seeded_teacher, n)
    headers = _ops(mint_token)

    by_q = (await client.get("/platform/users", params={"q": "EXTRA2"}, headers=headers)).json()
    assert [i["email"] for i in by_q["items"]] == ["extra2@example.com"]
    by_name = (await client.get("/platform/users", params={"q": "教师03"}, headers=headers)).json()
    assert [i["email"] for i in by_name["items"]] == ["extra3@example.com"]

    by_tenant = (
        await client.get(
            "/platform/users", params={"tenantId": str(seeded_teacher.other_tenant.id)}, headers=headers
        )
    ).json()
    assert by_tenant["pagination"]["total"] == 3

    by_pool = (await client.get("/platform/users", params={"pool": "ops"}, headers=headers)).json()
    assert [i["casdoorId"] for i in by_pool["items"]] == [OPS_SUB]

    none_disabled = (
        await client.get("/platform/users", params={"status": "disabled"}, headers=headers)
    ).json()
    assert none_disabled["items"] == []

    page1 = (await client.get("/platform/users", params={"pageSize": 2, "page": 1}, headers=headers)).json()
    page3 = (await client.get("/platform/users", params={"pageSize": 2, "page": 3}, headers=headers)).json()
    assert page1["pagination"] == {"page": 1, "pageSize": 2, "total": 5, "pageCount": 3}
    assert len(page1["items"]) == 2 and len(page3["items"]) == 1
    page2 = (await client.get("/platform/users", params={"pageSize": 2, "page": 2}, headers=headers)).json()
    ids = [i["id"] for p in (page1, page2, page3) for i in p["items"]]
    assert len(set(ids)) == 5

    bad = await client.get("/platform/users", params={"pool": "nope"}, headers=headers)
    assert bad.status_code == 422


async def test_disable_blocks_next_request_and_enable_restores(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    ops_user: User,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    ref = await fake_casdoor.create_user(
        organization=BIZ_ORG,
        username="teacher-demo",
        display_name="示例教师",
        email="teacher@example.com",
        password="x",  # noqa: S106
    )
    fake_casdoor.users[(BIZ_ORG, "teacher-demo")]["id"] = seeded_teacher.user.casdoor_id
    assert ref.username == "teacher-demo"
    teacher = _auth(mint_token(sub=seeded_teacher.user.casdoor_id))
    assert (await client.get("/classes", headers=teacher)).status_code == 200

    ops = _ops(mint_token)
    response = await client.post(f"/platform/users/{seeded_teacher.user.id}/disable", headers=ops)
    assert response.status_code == 200
    assert response.json() == {
        "id": str(seeded_teacher.user.id),
        "status": "disabled",
        "casdoorSynced": True,
    }
    assert fake_casdoor.users[(BIZ_ORG, "teacher-demo")]["forbidden"] is True

    blocked = await client.get("/classes", headers=teacher)
    assert blocked.status_code == 403
    assert blocked.json()["code"] == "account_disabled"

    response = await client.post(f"/platform/users/{seeded_teacher.user.id}/enable", headers=ops)
    assert response.json()["status"] == "active"
    assert response.json()["casdoorSynced"] is True
    assert fake_casdoor.users[(BIZ_ORG, "teacher-demo")]["forbidden"] is False
    assert (await client.get("/classes", headers=teacher)).status_code == 200

    async with session_factory() as session:
        logs = (await session.execute(select(AuditLog).order_by(AuditLog.created_at))).scalars().all()
    # 顺序无关比较：Windows 时钟粒度粗，同一刻写下的几行 created_at 可能相同，按它排序不稳定。
    assert sorted(log.action for log in logs) == ["user.disable", "user.enable"]
    assert all(log.tenant_id == seeded_teacher.home_tenant.id for log in logs)
    assert all(log.actor_pool == "ops" and log.actor_user_id == ops_user.id for log in logs)
    assert all(log.target_id == str(seeded_teacher.user.id) for log in logs)


async def test_unconfigured_casdoor_reports_not_synced(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, ops_user: User
) -> None:
    # 不覆盖 get_casdoor_admin：测试环境未配置管理凭据 → 桩抛 503，被吞掉。
    response = await client.post(
        f"/platform/users/{seeded_teacher.user.id}/disable", headers=_ops(mint_token)
    )
    assert response.status_code == 200
    assert response.json()["status"] == "disabled"
    assert response.json()["casdoorSynced"] is False


async def test_casdoor_failure_after_commit_is_not_an_error(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    ops_user: User,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    fake_casdoor.fail_with = CasdoorAdminError(reason="boom")
    response = await client.post(
        f"/platform/users/{seeded_teacher.user.id}/disable", headers=_ops(mint_token)
    )
    assert response.status_code == 200
    assert response.json()["casdoorSynced"] is False
    async with session_factory() as session:
        stored = await session.get(User, seeded_teacher.user.id)
        assert stored is not None and stored.status == UserStatus.DISABLED


async def test_self_disable_rejected(
    client: AsyncClient, mint_token: MintTokenFn, ops_user: User, session_factory: SessionFactory
) -> None:
    response = await client.post(f"/platform/users/{ops_user.id}/disable", headers=_ops(mint_token))
    assert response.status_code == 409
    assert response.json()["code"] == "cannot_disable_self"
    async with session_factory() as session:
        stored = await session.get(User, ops_user.id)
        assert stored is not None and stored.status == UserStatus.ACTIVE


async def test_unknown_user_404_and_user_without_membership_audits_under_platform(
    client: AsyncClient,
    mint_token: MintTokenFn,
    ops_user: User,
    session_factory: SessionFactory,
) -> None:
    ops = _ops(mint_token)
    assert (await client.post(f"/platform/users/{uuid4()}/disable", headers=ops)).status_code == 404

    async with session_factory() as session:
        loner = User(
            casdoor_id="u-loner",
            email=None,
            display_name="无空间",
            pool=UserPool.BIZ,
            status=UserStatus.ACTIVE,
        )
        session.add(loner)
        await session.commit()
    response = await client.post(f"/platform/users/{loner.id}/disable", headers=ops)
    assert response.status_code == 200
    assert response.json()["casdoorSynced"] is False  # 没有邮箱，无从回查 Casdoor
    async with session_factory() as session:
        log = (await session.execute(select(AuditLog))).scalars().one()
    assert log.tenant_id == PLATFORM_TENANT_ID


async def test_responses_never_contain_tokens_or_secrets(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, ops_user: User
) -> None:
    ops = _ops(mint_token)
    listing = await client.get("/platform/users", headers=ops)
    changed = await client.post(f"/platform/users/{seeded_teacher.user.id}/disable", headers=ops)
    for response in (listing, changed):
        text = response.text.lower()
        for needle in ("token", "secret", "password", "eyj"):
            assert needle not in text


@pytest.mark.parametrize("path", ["/platform/users"])
async def test_ops_disabled_user_locked_out(
    client: AsyncClient, mint_token: MintTokenFn, ops_user: User, session_factory: SessionFactory, path: str
) -> None:
    async with session_factory() as session:
        stored = await session.get(User, ops_user.id)
        assert stored is not None
        stored.status = UserStatus.DISABLED
        await session.commit()
    assert (await client.get(path, headers=_ops(mint_token))).status_code == 404
