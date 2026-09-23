"""``/usage``：明细分页、教师 ◐ 仅自己/校管 ● 全租户、月份半开窗口、``costCny`` 是

JSON number 不是字符串、``/usage/quota`` 对教师也可见（◐ 的显式例外）。
"""

from __future__ import annotations

from datetime import datetime, timedelta
from decimal import Decimal

from httpx import AsyncClient

from jianti_adapters.db.models.billing import TenantQuota, UsageRecord
from jianti_core.time import now
from jianti_domains.billing.periods import month_bounds
from jianti_domains.billing.quota import QuotaOnExceed, QuotaPeriod
from jianti_domains.model_calls import ModelProfileScope, UsagePurpose
from tests.api.conftest import MintTokenFn, SeededTeacher


def _auth_headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def _seed_usage(
    session_factory,
    *,
    tenant_id,
    user_id=None,
    created_at: datetime,
    cost_cny: Decimal | None = None,
    input_tokens: int = 10,
) -> UsageRecord:
    async with session_factory() as session:
        row = UsageRecord(
            tenant_id=tenant_id,
            user_id=user_id,
            scope=ModelProfileScope.PLATFORM,
            purpose=UsagePurpose.PAGE_EXTRACTION,
            provider="anthropic-messages",
            model="claude",
            input_tokens=input_tokens,
            cost_cny=cost_cny,
            created_at=created_at,
        )
        session.add(row)
        await session.commit()
        await session.refresh(row)
        return row


async def test_list_usage_shape_and_page_size_limit(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, session_factory
) -> None:
    await _seed_usage(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        user_id=seeded_teacher.user.id,
        created_at=now(),
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await client.get("/usage", headers=_auth_headers(token))
    assert response.status_code == 200
    body = response.json()
    assert body["pagination"]["total"] == 1
    assert "items" in body and "pagination" in body

    too_big = await client.get("/usage?pageSize=101", headers=_auth_headers(token))
    assert too_big.status_code == 422


async def test_cost_cny_serializes_as_json_number_not_string(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, session_factory
) -> None:
    await _seed_usage(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        user_id=seeded_teacher.user.id,
        created_at=now(),
        cost_cny=Decimal("1.500000"),
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get("/usage", headers=_auth_headers(token))
    cost = response.json()["items"][0]["costCny"]
    assert isinstance(cost, float)
    assert cost == 1.5


async def test_unpriced_usage_has_null_cost_not_zero(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, session_factory
) -> None:
    await _seed_usage(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        user_id=seeded_teacher.user.id,
        created_at=now(),
        cost_cny=None,
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get("/usage", headers=_auth_headers(token))
    assert response.json()["items"][0]["costCny"] is None


async def test_teacher_only_sees_own_usage_school_admin_sees_all(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_second_teacher,
    seeded_school_admin,
    session_factory,
) -> None:
    created_at = now()
    await _seed_usage(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        user_id=seeded_teacher.user.id,
        created_at=created_at,
    )
    await _seed_usage(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        user_id=seeded_second_teacher.id,
        created_at=created_at,
    )

    teacher_token = mint_token(sub=seeded_teacher.user.casdoor_id)
    teacher_response = await client.get("/usage", headers=_auth_headers(teacher_token))
    assert teacher_response.json()["pagination"]["total"] == 1

    admin_token = mint_token(sub=seeded_school_admin.casdoor_id)
    admin_response = await client.get("/usage", headers=_auth_headers(admin_token))
    assert admin_response.json()["pagination"]["total"] == 2


async def test_month_filter_uses_half_open_shanghai_window(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, session_factory
) -> None:
    start, end = month_bounds(2026, 3)
    tenant_id = seeded_teacher.home_tenant.id
    user_id = seeded_teacher.user.id
    await _seed_usage(session_factory, tenant_id=tenant_id, user_id=user_id, created_at=start)  # 属于 3 月
    await _seed_usage(
        session_factory, tenant_id=tenant_id, user_id=user_id, created_at=end - timedelta(microseconds=1)
    )
    await _seed_usage(
        session_factory, tenant_id=tenant_id, user_id=user_id, created_at=end
    )  # 不属于 3 月（半开）

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get("/usage?month=2026-03", headers=_auth_headers(token))
    assert response.json()["pagination"]["total"] == 2


async def test_usage_summary_groups_by_profile_and_returns_totals(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, session_factory
) -> None:
    start, _ = month_bounds(2026, 3)
    await _seed_usage(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        user_id=seeded_teacher.user.id,
        created_at=start,
        cost_cny=Decimal("2.0"),
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get("/usage/summary?month=2026-03", headers=_auth_headers(token))
    assert response.status_code == 200
    body = response.json()
    assert body["month"] == "2026-03"
    assert len(body["items"]) == 1
    assert body["items"][0]["profileKey"] == "deleted:anthropic-messages:claude"
    assert body["totals"]["inputTokens"] == 10


async def test_quota_status_visible_to_teacher_shows_tenant_level_data(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, session_factory
) -> None:
    """◐ 的显式例外：配额是租户级事实，教师也能看到（不按 user_id 过滤）。"""
    async with session_factory() as session:
        session.add(
            TenantQuota(
                tenant_id=seeded_teacher.home_tenant.id,
                period=QuotaPeriod.MONTH,
                max_pages=100,
                max_input_tokens=None,
                max_output_tokens=None,
                max_variations=None,
                reset_at=now(),
                on_exceed=QuotaOnExceed.BLOCK,
            )
        )
        await session.commit()

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get("/usage/quota", headers=_auth_headers(token))
    assert response.status_code == 200
    body = response.json()
    assert len(body["quotas"]) == 1
    assert body["quotas"][0]["limits"]["maxPages"] == 100


async def test_quota_status_empty_when_no_quota_configured(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get("/usage/quota", headers=_auth_headers(token))
    assert response.status_code == 200
    assert response.json()["quotas"] == []
