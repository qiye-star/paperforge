"""阶段 14 B1：``/platform/tenants*``——租户列表、创建（含初始管理员邀请）、停用/启用、软删除/恢复。

SQLite 内存库 + ``FakeCasdoorAdmin``。停用强制本身（A2）已在 ``test_disable_enforcement.py`` 覆盖，
这里只验证「经 B1 端点停用后教师下一个请求得到 ``tenant_disabled``、数据行仍在」这条端到端链路。
"""

from __future__ import annotations

from collections.abc import Iterator
from datetime import timedelta
from decimal import Decimal
from typing import Any
from uuid import UUID, uuid4

import pytest
from httpx import AsyncClient
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.auth.casdoor_admin import FakeCasdoorAdmin
from jianti_adapters.db.enums import InvitationStatus, MembershipRole, TenantKind, TenantStatus, UserPool
from jianti_adapters.db.models.billing import TenantSettings, UsageRecord
from jianti_adapters.db.models.identity import AuditLog, Invitation, Tenant, TenantMember
from jianti_adapters.db.models.papers import Paper
from jianti_api.deps import get_casdoor_admin
from jianti_api.main import app
from jianti_core.time import now
from jianti_core.types import PLATFORM_TENANT_ID
from jianti_domains.model_calls import ModelProfileScope, UsagePurpose
from tests.api.conftest import OPS_AUD, OPS_ORG, MintTokenFn, SeededTeacher

SessionFactory = async_sessionmaker[AsyncSession]


def _ops(mint_token: MintTokenFn) -> dict[str, str]:
    return {
        "Authorization": f"Bearer {mint_token(sub='u-ops-admin', organization=OPS_ORG, audience=OPS_AUD)}"
    }


@pytest.fixture
def fake_casdoor() -> Iterator[FakeCasdoorAdmin]:
    fake = FakeCasdoorAdmin()
    app.dependency_overrides[get_casdoor_admin] = lambda: fake
    yield fake
    app.dependency_overrides.pop(get_casdoor_admin, None)


async def _create(
    client: AsyncClient,
    headers: dict[str, str],
    *,
    name: str = "新学校",
    kind: str = "school",
    email: str = "admin@new.test",
) -> dict[str, Any]:
    response = await client.post(
        "/platform/tenants", headers=headers, json={"kind": kind, "name": name, "adminEmail": email}
    )
    assert response.status_code == 201, response.text
    body: dict[str, Any] = response.json()
    return body


async def _actions(factory: SessionFactory, tenant_id: str) -> list[str]:
    """该租户的审计动作，**排序后**返回（顺序无关）。

    同一请求里连写的两条审计行 ``created_at`` 可能相同（时钟分辨率），主键是随机 uuid4，
    没有可用的次序键——断言顺序会随机失败。这里只断言集合与条数。
    """
    async with factory() as session:
        rows = await session.execute(select(AuditLog.action).where(AuditLog.tenant_id == UUID(tenant_id)))
        return sorted(r for (r,) in rows)


# ── 创建 ─────────────────────────────────────────────────────────────


async def test_create_response_is_not_cacheable(
    client: AsyncClient, mint_token: MintTokenFn, fake_casdoor: FakeCasdoorAdmin
) -> None:
    """终审 I5：回执带初始管理员的一次性初始密码，``Cache-Control: no-store``（与名册导入同口径）。"""
    response = await client.post(
        "/platform/tenants",
        headers=_ops(mint_token),
        json={"kind": "school", "name": "缓存头检查", "adminEmail": "c@new.test"},
    )
    assert response.status_code == 201, response.text
    assert response.json()["initialPassword"]
    assert response.headers["cache-control"] == "no-store"


async def test_create_school_tenant_with_admin_invitation(
    client: AsyncClient,
    mint_token: MintTokenFn,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    headers = _ops(mint_token)
    body = await _create(client, headers, email="Admin@New.Test")

    tenant = body["tenant"]
    assert tenant["name"] == "新学校"
    assert tenant["kind"] == "school"
    assert tenant["status"] == "active"
    assert tenant["deletedAt"] is None
    assert tenant["userCount"] == 0
    assert body["invitation"]["email"] == "admin@new.test"
    assert body["invitation"]["role"] == "school_admin"
    assert body["invitation"]["status"] == "pending"
    assert isinstance(body["initialPassword"], str)
    assert len(body["initialPassword"]) >= 12
    (call,) = fake_casdoor.calls_named("create_user")
    assert call["organization"] == "jianti-biz"

    async with session_factory() as session:
        settings_row = (
            await session.execute(
                select(TenantSettings).where(TenantSettings.tenant_id == UUID(tenant["id"]))
            )
        ).scalar_one()
        assert settings_row.teacher_mode.value == "school"
        row = await session.get(Tenant, UUID(tenant["id"]))
        assert row is not None
        assert row.casdoor_org == "jianti-biz"
    assert await _actions(session_factory, tenant["id"]) == sorted(["tenant.create", "tenant_admin.invite"])


async def test_create_personal_tenant_uses_personal_teacher_mode(
    client: AsyncClient,
    mint_token: MintTokenFn,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    body = await _create(client, _ops(mint_token), kind="personal", name="张老师", email="zhang@x.test")
    async with session_factory() as session:
        settings_row = (
            await session.execute(
                select(TenantSettings).where(TenantSettings.tenant_id == UUID(body["tenant"]["id"]))
            )
        ).scalar_one()
        assert settings_row.teacher_mode.value == "personal"


async def test_create_existing_casdoor_user_has_no_initial_password(
    client: AsyncClient, mint_token: MintTokenFn, fake_casdoor: FakeCasdoorAdmin
) -> None:
    headers = _ops(mint_token)
    first = await _create(client, headers, name="甲校", email="same@x.test")
    assert first["initialPassword"] is not None
    second = await _create(client, headers, name="乙校", email="same@x.test")
    assert second["initialPassword"] is None
    assert len(fake_casdoor.calls_named("create_user")) == 1


async def test_create_without_casdoor_management_is_503_and_writes_nothing(
    client: AsyncClient, mint_token: MintTokenFn, session_factory: SessionFactory
) -> None:
    response = await client.post(
        "/platform/tenants",
        headers=_ops(mint_token),
        json={"kind": "school", "name": "无账号服务", "adminEmail": "a@b.test"},
    )
    assert response.status_code == 503
    assert response.json()["code"] == "casdoor_admin_unavailable"
    async with session_factory() as session:
        assert (
            await session.execute(select(func.count()).select_from(Tenant).where(Tenant.name == "无账号服务"))
        ).scalar_one() == 0
        assert (await session.execute(select(func.count()).select_from(Invitation))).scalar_one() == 0
        assert (await session.execute(select(func.count()).select_from(AuditLog))).scalar_one() == 0
        assert (await session.execute(select(func.count()).select_from(TenantSettings))).scalar_one() == 0


@pytest.mark.parametrize(
    "payload",
    [
        {"kind": "platform", "name": "x", "adminEmail": "a@b.test"},
        {"kind": "school", "name": "", "adminEmail": "a@b.test"},
        {"kind": "school", "name": "x", "adminEmail": "not-an-email"},
        {"kind": "school", "name": "x"},
    ],
)
async def test_create_rejects_bad_payload(
    client: AsyncClient, mint_token: MintTokenFn, fake_casdoor: FakeCasdoorAdmin, payload: dict[str, str]
) -> None:
    response = await client.post("/platform/tenants", headers=_ops(mint_token), json=payload)
    assert response.status_code == 422
    assert response.json()["code"] == "validation_failed"


# ── 生命周期 ─────────────────────────────────────────────────────────


async def test_disable_then_enable_round_trip_with_audit(
    client: AsyncClient,
    mint_token: MintTokenFn,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    headers = _ops(mint_token)
    tenant_id = (await _create(client, headers))["tenant"]["id"]

    disabled = await client.post(f"/platform/tenants/{tenant_id}/disable", headers=headers)
    assert disabled.status_code == 200
    assert disabled.json()["status"] == "disabled"
    assert disabled.json()["deletedAt"] is None

    enabled = await client.post(f"/platform/tenants/{tenant_id}/enable", headers=headers)
    assert enabled.status_code == 200
    assert enabled.json()["status"] == "active"

    got = await client.get(f"/platform/tenants/{tenant_id}", headers=headers)
    assert got.status_code == 200
    assert got.json()["status"] == "active"
    assert await _actions(session_factory, tenant_id) == sorted(
        ["tenant.create", "tenant_admin.invite", "tenant.disable", "tenant.enable"]
    )


async def test_disabled_tenant_blocks_teacher_next_request_but_keeps_rows(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: SessionFactory,
) -> None:
    teacher = {"Authorization": f"Bearer {mint_token(sub=seeded_teacher.user.casdoor_id)}"}
    home = seeded_teacher.home_tenant.id
    assert (await client.get("/classes", headers=teacher)).status_code == 200

    response = await client.post(f"/platform/tenants/{home}/disable", headers=_ops(mint_token))
    assert response.status_code == 200

    blocked = await client.get("/classes", headers=teacher)
    assert blocked.status_code == 403
    assert blocked.json()["code"] == "tenant_disabled"
    async with session_factory() as session:
        members = (
            await session.execute(
                select(func.count()).select_from(TenantMember).where(TenantMember.tenant_id == home)
            )
        ).scalar_one()
        assert members == 1

    await client.post(f"/platform/tenants/{home}/enable", headers=_ops(mint_token))
    assert (await client.get("/classes", headers=teacher)).status_code == 200


async def test_patch_renames_tenant_and_audits(
    client: AsyncClient,
    mint_token: MintTokenFn,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    headers = _ops(mint_token)
    tenant_id = (await _create(client, headers))["tenant"]["id"]
    response = await client.patch(
        f"/platform/tenants/{tenant_id}", headers=headers, json={"name": "改名学校"}
    )
    assert response.status_code == 200
    assert response.json()["name"] == "改名学校"
    assert "tenant.update" in await _actions(session_factory, tenant_id)
    empty = await client.patch(f"/platform/tenants/{tenant_id}", headers=headers, json={"name": "  "})
    assert empty.status_code == 422


async def test_soft_delete_requires_matching_confirm_name(
    client: AsyncClient,
    mint_token: MintTokenFn,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    headers = _ops(mint_token)
    tenant_id = (await _create(client, headers, name="待删学校"))["tenant"]["id"]

    wrong = await client.post(
        f"/platform/tenants/{tenant_id}/soft-delete", headers=headers, json={"confirmName": "别的名字"}
    )
    assert wrong.status_code == 422
    assert wrong.json()["code"] == "tenant_name_mismatch"
    async with session_factory() as session:
        row = await session.get(Tenant, UUID(tenant_id))
        assert row is not None
        assert row.deleted_at is None
        assert row.status is TenantStatus.ACTIVE

    ok = await client.post(
        f"/platform/tenants/{tenant_id}/soft-delete", headers=headers, json={"confirmName": "待删学校"}
    )
    assert ok.status_code == 200
    body = ok.json()
    assert body["status"] == "disabled"
    assert body["deletedAt"] is not None
    assert "tenant.soft_delete" in await _actions(session_factory, tenant_id)

    again = await client.post(
        f"/platform/tenants/{tenant_id}/soft-delete", headers=headers, json={"confirmName": "待删学校"}
    )
    assert again.status_code == 409
    assert again.json()["code"] == "tenant_deleted"
    enable = await client.post(f"/platform/tenants/{tenant_id}/enable", headers=headers)
    assert enable.status_code == 409
    assert enable.json()["code"] == "tenant_deleted"


async def test_restore_within_window_clears_deleted_at_and_activates(
    client: AsyncClient,
    mint_token: MintTokenFn,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    headers = _ops(mint_token)
    tenant_id = (await _create(client, headers, name="恢复学校"))["tenant"]["id"]
    await client.post(
        f"/platform/tenants/{tenant_id}/soft-delete", headers=headers, json={"confirmName": "恢复学校"}
    )
    async with session_factory() as session:
        await session.execute(
            update(Tenant).where(Tenant.id == UUID(tenant_id)).values(deleted_at=now() - timedelta(days=89))
        )
        await session.commit()

    response = await client.post(f"/platform/tenants/{tenant_id}/restore", headers=headers)
    assert response.status_code == 200
    assert response.json()["deletedAt"] is None
    assert response.json()["status"] == "active"
    assert "tenant.restore" in await _actions(session_factory, tenant_id)


async def test_restore_after_window_is_409(
    client: AsyncClient,
    mint_token: MintTokenFn,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    headers = _ops(mint_token)
    tenant_id = (await _create(client, headers, name="过期学校"))["tenant"]["id"]
    await client.post(
        f"/platform/tenants/{tenant_id}/soft-delete", headers=headers, json={"confirmName": "过期学校"}
    )
    async with session_factory() as session:
        await session.execute(
            update(Tenant).where(Tenant.id == UUID(tenant_id)).values(deleted_at=now() - timedelta(days=91))
        )
        await session.commit()

    response = await client.post(f"/platform/tenants/{tenant_id}/restore", headers=headers)
    assert response.status_code == 409
    assert response.json()["code"] == "tenant_restore_window_passed"


async def test_restore_of_live_tenant_is_409(
    client: AsyncClient, mint_token: MintTokenFn, fake_casdoor: FakeCasdoorAdmin
) -> None:
    headers = _ops(mint_token)
    tenant_id = (await _create(client, headers))["tenant"]["id"]
    response = await client.post(f"/platform/tenants/{tenant_id}/restore", headers=headers)
    assert response.status_code == 409
    assert response.json()["code"] == "tenant_not_deleted"


# ── 平台租户与未知 id ────────────────────────────────────────────────


async def _seed_platform_tenant(factory: SessionFactory) -> None:
    async with factory() as session:
        session.add(
            Tenant(id=PLATFORM_TENANT_ID, name="平台", kind=TenantKind.PLATFORM, status=TenantStatus.ACTIVE)
        )
        await session.commit()


async def test_platform_tenant_is_excluded_and_untouchable(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    await _seed_platform_tenant(session_factory)
    headers = _ops(mint_token)
    listing = await client.get("/platform/tenants", headers=headers)
    assert PLATFORM_TENANT_ID not in {UUID(r["id"]) for r in listing.json()["items"]}
    assert all(r["kind"] != "platform" for r in listing.json()["items"])

    pid = PLATFORM_TENANT_ID
    for method, path, body in [
        ("GET", f"/platform/tenants/{pid}", None),
        ("PATCH", f"/platform/tenants/{pid}", {"name": "x"}),
        ("POST", f"/platform/tenants/{pid}/disable", None),
        ("POST", f"/platform/tenants/{pid}/enable", None),
        ("POST", f"/platform/tenants/{pid}/soft-delete", {"confirmName": "平台"}),
        ("POST", f"/platform/tenants/{pid}/restore", None),
    ]:
        response = await client.request(method, path, headers=headers, json=body)
        assert response.status_code == 404, f"{method} {path}"
        assert response.json()["code"] == "not_found"


async def test_unknown_tenant_is_404(client: AsyncClient, mint_token: MintTokenFn) -> None:
    response = await client.post(f"/platform/tenants/{uuid4()}/disable", headers=_ops(mint_token))
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_bad_confirm_body_is_validation_error(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    response = await client.post(
        f"/platform/tenants/{seeded_teacher.home_tenant.id}/soft-delete", headers=_ops(mint_token), json={}
    )
    assert response.status_code == 422
    assert response.json()["code"] == "validation_failed"


# ── 列表 ─────────────────────────────────────────────────────────────


async def test_list_counts_filters_and_pagination(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: Any,
) -> None:
    home = seeded_teacher.home_tenant.id
    headers = _ops(mint_token)
    listing = await client.get("/platform/tenants", headers=headers)
    assert listing.status_code == 200
    body = listing.json()
    assert set(body) == {"items", "pagination"}
    assert body["pagination"]["total"] == 2
    home_row = next(r for r in body["items"] if r["id"] == str(home))
    assert home_row["userCount"] == 1
    assert home_row["questionCount"] == 3
    assert home_row["monthUsageCostCny"] is None
    assert set(home_row) >= {
        "id", "name", "kind", "status", "createdAt", "deletedAt",
        "userCount", "questionCount", "paperCount", "monthUsageCostCny",
    }  # fmt: skip
    other_row = next(r for r in body["items"] if r["id"] == str(seeded_teacher.other_tenant.id))
    assert other_row["userCount"] == 0
    assert other_row["questionCount"] == 1
    assert other_row["paperCount"] == 0


async def test_list_filters_status_kind_q_and_include_deleted(
    client: AsyncClient,
    mint_token: MintTokenFn,
    fake_casdoor: FakeCasdoorAdmin,
    seeded_teacher: SeededTeacher,
    session_factory: SessionFactory,
) -> None:
    headers = _ops(mint_token)
    personal_id = (await _create(client, headers, kind="personal", name="个人空间甲", email="p@x.test"))[
        "tenant"
    ]["id"]
    await client.post(f"/platform/tenants/{seeded_teacher.other_tenant.id}/disable", headers=headers)
    await client.post(
        f"/platform/tenants/{seeded_teacher.home_tenant.id}/soft-delete",
        headers=headers,
        json={"confirmName": "示例一中"},
    )

    async def ids(query: str) -> set[str]:
        response = await client.get(f"/platform/tenants{query}", headers=headers)
        assert response.status_code == 200, response.text
        return {r["id"] for r in response.json()["items"]}

    assert await ids("") == {personal_id, str(seeded_teacher.other_tenant.id)}
    assert await ids("?includeDeleted=true") == {
        personal_id,
        str(seeded_teacher.other_tenant.id),
        str(seeded_teacher.home_tenant.id),
    }
    assert await ids("?status=disabled") == {str(seeded_teacher.other_tenant.id)}
    assert await ids("?status=disabled&includeDeleted=true") == {
        str(seeded_teacher.other_tenant.id),
        str(seeded_teacher.home_tenant.id),
    }
    assert await ids("?kind=personal") == {personal_id}
    assert await ids("?q=个人空间") == {personal_id}
    assert await ids("?q=%25") == set()  # 通配符按字面量匹配

    page = await client.get("/platform/tenants?pageSize=1&page=2&sort=name", headers=headers)
    assert page.status_code == 200
    assert page.json()["pagination"]["total"] == 2
    assert len(page.json()["items"]) == 1

    bad = await client.get("/platform/tenants?pageSize=1000", headers=headers)
    assert bad.status_code == 422
    assert bad.json()["code"] == "validation_failed"
    assert (await client.get("/platform/tenants?kind=platform", headers=headers)).status_code == 422
    assert (await client.get("/platform/tenants?sort=bogus", headers=headers)).status_code == 422


async def test_list_month_usage_counts_only_platform_scope_in_billing_month(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: SessionFactory,
) -> None:
    home = seeded_teacher.home_tenant.id

    def record(scope: ModelProfileScope, cost: str | None, created_at_delta: timedelta) -> UsageRecord:
        return UsageRecord(
            tenant_id=home,
            scope=scope,
            purpose=UsagePurpose.PAGE_EXTRACTION,
            provider="openai-chat-completions",
            model="m",
            cost_cny=None if cost is None else Decimal(cost),
            created_at=now() + created_at_delta,
        )

    async with session_factory() as session:
        session.add_all(
            [
                record(ModelProfileScope.PLATFORM, "1.50", timedelta(0)),
                record(ModelProfileScope.PLATFORM, "0.25", timedelta(0)),
                record(ModelProfileScope.PLATFORM, None, timedelta(0)),  # 未定价：不计
                record(ModelProfileScope.PERSONAL, "9.00", timedelta(0)),  # 自带 Key：不计
                record(ModelProfileScope.PLATFORM, "7.00", -timedelta(days=70)),  # 上上月：不计
            ]
        )
        await session.commit()
    listing = await client.get("/platform/tenants", headers=_ops(mint_token))
    row = next(r for r in listing.json()["items"] if r["id"] == str(home))
    assert Decimal(str(row["monthUsageCostCny"])) == Decimal("1.75")


async def test_list_counts_papers(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: SessionFactory,
) -> None:
    home = seeded_teacher.home_tenant.id
    async with session_factory() as session:
        session.add_all(
            [Paper(tenant_id=home, title="卷一", created_by=seeded_teacher.user.id) for _ in range(2)]
        )
        await session.commit()
    listing = await client.get("/platform/tenants", headers=_ops(mint_token))
    row = next(r for r in listing.json()["items"] if r["id"] == str(home))
    assert row["paperCount"] == 2


# ── 闸门 ─────────────────────────────────────────────────────────────


async def test_business_pool_token_gets_404_on_tenant_lifecycle_endpoints(
    client: AsyncClient, mint_token: MintTokenFn
) -> None:
    headers = {"Authorization": f"Bearer {mint_token(organization='jianti-biz', audience='jianti-teacher')}"}
    tid = uuid4()
    for method, path, body in [
        ("GET", "/platform/tenants", None),
        ("POST", "/platform/tenants", {"kind": "school", "name": "x", "adminEmail": "a@b.test"}),
        ("GET", f"/platform/tenants/{tid}", None),
        ("PATCH", f"/platform/tenants/{tid}", {"name": "x"}),
        ("POST", f"/platform/tenants/{tid}/disable", None),
        ("POST", f"/platform/tenants/{tid}/enable", None),
        ("POST", f"/platform/tenants/{tid}/soft-delete", {"confirmName": "x"}),
        ("POST", f"/platform/tenants/{tid}/restore", None),
    ]:
        response = await client.request(method, path, headers=headers, json=body)
        assert response.status_code == 404, f"{method} {path}"
        assert response.json()["code"] == "not_found"


async def test_invitation_role_and_status_persisted(
    client: AsyncClient,
    mint_token: MintTokenFn,
    fake_casdoor: FakeCasdoorAdmin,
    session_factory: SessionFactory,
) -> None:
    body = await _create(client, _ops(mint_token))
    async with session_factory() as session:
        inv = (
            await session.execute(
                select(Invitation).where(Invitation.tenant_id == UUID(body["tenant"]["id"]))
            )
        ).scalar_one()
        assert inv.role is MembershipRole.SCHOOL_ADMIN
        assert inv.status is InvitationStatus.PENDING
        assert inv.casdoor_id
        assert UserPool.BIZ is not None
