"""B4：配额总览、配额删除与跨租户用量聚合端点。"""

from __future__ import annotations

from datetime import UTC, datetime
from decimal import Decimal
from uuid import UUID, uuid4

from httpx import AsyncClient
from sqlalchemy import select

from jianti_adapters.db.models.billing import ModelProfile, TenantQuota, UsageRecord
from jianti_adapters.db.models.identity import AuditLog
from jianti_core.time import now
from jianti_core.types import PLATFORM_TENANT_ID
from jianti_domains.model_calls import ModelProfileScope, ModelProtocol, UsagePurpose
from tests.api.conftest import OPS_AUD, OPS_ORG, MintTokenFn, SeededTeacher


def _ops(mint_token: MintTokenFn) -> dict[str, str]:
    token = mint_token(sub="u-ops-admin", organization=OPS_ORG, audience=OPS_AUD)
    return {"Authorization": f"Bearer {token}"}


def _biz(mint_token: MintTokenFn) -> dict[str, str]:
    return {"Authorization": f"Bearer {mint_token(organization='jianti-biz', audience='jianti-teacher')}"}


async def _record(
    session_factory,
    tenant_id: UUID,
    *,
    created_at: datetime,
    model: str = "m-a",
    profile_id: UUID | None = None,
    scope: ModelProfileScope = ModelProfileScope.PLATFORM,
    purpose: UsagePurpose = UsagePurpose.PAGE_EXTRACTION,
    cost: str | None = "1.5",
    input_tokens: int = 100,
    output_tokens: int = 10,
    cached: int = 0,
    document_id: UUID | None = None,
    page_number: int | None = None,
    page_count: int = 1,
) -> None:
    async with session_factory() as session:
        session.add(
            UsageRecord(
                tenant_id=tenant_id,
                model_profile_id=profile_id,
                scope=scope,
                purpose=purpose,
                provider="anthropic-messages",
                model=model,
                input_tokens=input_tokens,
                output_tokens=output_tokens,
                cached_input_tokens=cached,
                cost_cny=Decimal(cost) if cost is not None else None,
                created_at=created_at,
                document_id=document_id,
                page_number=page_number,
                page_count=page_count,
            )
        )
        await session.commit()


# ── 配额 ──────────────────────────────────────────────────────────────────


async def test_business_token_gets_404(client: AsyncClient, mint_token: MintTokenFn) -> None:
    headers = _biz(mint_token)
    for method, path in [
        ("GET", "/platform/quotas"),
        ("DELETE", f"/platform/tenants/{uuid4()}/quotas/month"),
        ("GET", "/platform/usage?month=2026-07"),
    ]:
        response = await client.request(method, path, headers=headers)
        assert response.status_code == 404, path
        assert response.json()["code"] == "not_found"


async def test_quotas_list_used_vs_limit_and_filter(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, session_factory
) -> None:
    headers = _ops(mint_token)
    home, other = seeded_teacher.home_tenant, seeded_teacher.other_tenant
    for tenant, pages, on_exceed in ((home, 1, "block"), (other, 100, "warn")):
        r = await client.put(
            f"/platform/tenants/{tenant.id}/quotas/month",
            headers=headers,
            json={"maxPages": pages, "maxInputTokens": 150, "onExceed": on_exceed},
        )
        assert r.status_code == 200
    await _record(session_factory, home.id, created_at=now())
    await _record(session_factory, home.id, created_at=now(), scope=ModelProfileScope.TENANT)  # 不计额

    response = await client.get("/platform/quotas", headers=headers)
    assert response.status_code == 200
    body = response.json()
    assert body["pagination"]["total"] == 2
    by_name = {item["tenantName"]: item for item in body["items"]}
    h = by_name[home.name]
    assert h["tenantId"] == str(home.id) and h["tenantStatus"] == "active"
    assert h["period"] == "month" and h["limits"]["maxPages"] == 1
    assert h["used"]["inputTokens"] == 100
    assert h["breaching"] is False and h["breaches"] == []
    assert by_name[other.name]["used"]["inputTokens"] == 0

    await _record(session_factory, home.id, created_at=now(), input_tokens=60)
    body = (await client.get("/platform/quotas", headers=headers)).json()
    h = {i["tenantName"]: i for i in body["items"]}[home.name]
    assert h["used"]["inputTokens"] == 160 and h["breaching"] is True
    assert h["breaches"][0]["limitName"] == "max_input_tokens"

    filtered = (await client.get("/platform/quotas", params={"q": "二中"}, headers=headers)).json()
    assert [i["tenantName"] for i in filtered["items"]] == [other.name]
    empty = (await client.get("/platform/quotas", params={"q": "不存在"}, headers=headers)).json()
    assert empty["items"] == [] and empty["pagination"]["total"] == 0
    assert (
        await client.get("/platform/quotas", params={"pageSize": 500}, headers=headers)
    ).status_code == 422


async def test_quota_negative_limit_rejected_delete_and_audits(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, session_factory
) -> None:
    headers = _ops(mint_token)
    tid = seeded_teacher.home_tenant.id
    for field in ("maxInputTokens", "maxOutputTokens", "maxPages", "maxVariations"):
        r = await client.put(f"/platform/tenants/{tid}/quotas/month", headers=headers, json={field: -1})
        assert r.status_code == 422, field
    ok = await client.put(
        f"/platform/tenants/{tid}/quotas/day", headers=headers, json={"maxPages": 0, "maxVariations": None}
    )
    assert ok.status_code == 200 and ok.json()["maxPages"] == 0

    assert (await client.delete(f"/platform/tenants/{tid}/quotas/month", headers=headers)).status_code == 404
    assert (
        await client.delete(f"/platform/tenants/{uuid4()}/quotas/day", headers=headers)
    ).status_code == 404
    assert (await client.delete(f"/platform/tenants/{tid}/quotas/day", headers=headers)).status_code == 204
    assert (await client.delete(f"/platform/tenants/{tid}/quotas/day", headers=headers)).status_code == 404

    async with session_factory() as session:
        remaining = (await session.execute(select(TenantQuota).where(TenantQuota.tenant_id == tid))).first()
        logs = (
            (
                await session.execute(
                    select(AuditLog).where(AuditLog.tenant_id == tid).order_by(AuditLog.created_at)
                )
            )
            .scalars()
            .all()
        )
    assert remaining is None
    # 顺序无关比较：Windows 时钟粒度粗，同一刻写下的几行 created_at 可能相同，按它排序不稳定。
    assert sorted(log.action for log in logs) == ["quota.delete", "quota.upsert"]
    [upsert] = [log for log in logs if log.action == "quota.upsert"]
    assert upsert.actor_pool == "ops" and upsert.target_id == "day"
    assert upsert.detail["period"] == "day"


# ── 用量聚合 ──────────────────────────────────────────────────────────────


async def _platform_profile(session_factory, name: str, model: str) -> UUID:
    async with session_factory() as session:
        profile = ModelProfile(
            tenant_id=PLATFORM_TENANT_ID,
            scope=ModelProfileScope.PLATFORM,
            display_name=name,
            provider=ModelProtocol.ANTHROPIC_MESSAGES,
            base_url="https://example.com",
            model=model,
            api_key_mask="x",
        )
        session.add(profile)
        await session.commit()
        return profile.id


async def test_usage_aggregation(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, session_factory
) -> None:
    headers = _ops(mint_token)
    home, other = seeded_teacher.home_tenant, seeded_teacher.other_tenant
    pa_id = await _platform_profile(session_factory, "模型甲", "m-a")
    pb_id = await _platform_profile(session_factory, "模型乙", "m-b")

    july = datetime(2026, 7, 15, 4, tzinfo=UTC)
    aug = datetime(2026, 8, 15, 4, tzinfo=UTC)
    await _record(session_factory, home.id, created_at=july, profile_id=pa_id, model="m-a", cost="1.5")
    await _record(
        session_factory, home.id, created_at=july, profile_id=pa_id, model="m-a", cost=None, cached=7
    )
    await _record(session_factory, home.id, created_at=july, profile_id=pb_id, model="m-b", cost="2")
    await _record(session_factory, home.id, created_at=aug, profile_id=pa_id, model="m-a", cost="4")
    await _record(session_factory, other.id, created_at=july, profile_id=pa_id, model="m-a", cost=None)
    await _record(session_factory, other.id, created_at=july, profile_id=uuid4(), model="gone", cost="3")
    await _record(
        session_factory,
        other.id,
        created_at=july,
        profile_id=None,
        model="own",
        cost="9",
        scope=ModelProfileScope.TENANT,
    )

    response = await client.get("/platform/usage", params={"month": "2026-07"}, headers=headers)
    assert response.status_code == 200
    body = response.json()
    assert body["month"] == "2026-07"
    assert len(body["items"]) == 5
    rows = {(r["tenantName"], r["scope"], r["profileKey"]): r for r in body["items"]}

    ha = rows[(home.name, "platform", str(pa_id))]
    assert ha["tenantId"] == str(home.id) and ha["month"] == "2026-07"
    assert ha["displayName"] == "模型甲" and ha["deleted"] is False
    assert ha["provider"] == "anthropic-messages" and ha["model"] == "m-a"
    assert ha["inputTokens"] == 200 and ha["outputTokens"] == 20 and ha["cachedTokens"] == 7
    assert ha["costCny"] == 1.5 and ha["unpricedRecordCount"] == 1
    hb = rows[(home.name, "platform", str(pb_id))]
    assert hb["costCny"] == 2.0 and hb["unpricedRecordCount"] == 0

    oa = rows[(other.name, "platform", str(pa_id))]
    assert oa["costCny"] is None and oa["unpricedRecordCount"] == 1  # NULL，不是 0
    gone = rows[(other.name, "platform", "deleted:anthropic-messages:gone")]
    assert gone["deleted"] is True and gone["displayName"] is None and gone["costCny"] == 3.0
    own = rows[(other.name, "tenant", "deleted:anthropic-messages:own")]
    assert own["costCny"] == 9.0

    sub = {(s["tenantName"], s["scope"]): s for s in body["subtotals"]}
    assert len(sub) == 3
    assert sub[(home.name, "platform")]["costCny"] == 3.5
    assert sub[(home.name, "platform")]["inputTokens"] == 300
    assert sub[(home.name, "platform")]["unpricedRecordCount"] == 1
    assert sub[(other.name, "platform")]["costCny"] == 3.0
    assert sub[(other.name, "tenant")]["costCny"] == 9.0
    totals = {t["scope"]: t for t in body["totals"]}
    assert set(totals) == {"platform", "tenant"}
    assert totals["platform"]["costCny"] == 6.5 and totals["platform"]["unpricedRecordCount"] == 2
    assert totals["tenant"]["costCny"] == 9.0

    only = await client.get(
        "/platform/usage", params={"month": "2026-07", "tenantId": str(other.id)}, headers=headers
    )
    assert {i["tenantName"] for i in only.json()["items"]} == {other.name}

    august = (await client.get("/platform/usage", params={"month": "2026-08"}, headers=headers)).json()
    assert [(i["tenantName"], i["costCny"]) for i in august["items"]] == [(home.name, 4.0)]
    empty = (await client.get("/platform/usage", params={"month": "2026-09"}, headers=headers)).json()
    assert empty == {"month": "2026-09", "items": [], "subtotals": [], "totals": []}


async def test_usage_null_cost_totals_and_page_dedup(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, session_factory
) -> None:
    headers = _ops(mint_token)
    home = seeded_teacher.home_tenant
    july = datetime(2026, 7, 10, 4, tzinfo=UTC)
    doc_a, doc_b = uuid4(), uuid4()
    await _record(session_factory, home.id, created_at=july, cost=None, document_id=doc_a, page_number=1)
    await _record(session_factory, home.id, created_at=july, cost=None, document_id=doc_a, page_number=1)
    await _record(session_factory, home.id, created_at=july, cost=None, document_id=doc_a, page_number=2)
    await _record(session_factory, home.id, created_at=july, cost=None, document_id=doc_b, page_count=3)
    await _record(
        session_factory, home.id, created_at=july, cost=None, purpose=UsagePurpose.VARIATION_GENERATION
    )
    body = (await client.get("/platform/usage", params={"month": "2026-07"}, headers=headers)).json()
    assert len(body["items"]) == 1
    item = body["items"][0]
    assert item["pages"] == 5 and item["costCny"] is None and item["unpricedRecordCount"] == 5
    assert body["subtotals"][0]["costCny"] is None and body["subtotals"][0]["pages"] == 5
    assert body["totals"][0]["costCny"] is None


async def test_usage_param_errors(client: AsyncClient, mint_token: MintTokenFn) -> None:
    headers = _ops(mint_token)
    assert (await client.get("/platform/usage", headers=headers)).status_code == 422
    assert (
        await client.get("/platform/usage", params={"month": "2026-13"}, headers=headers)
    ).status_code == 422
    assert (await client.get("/platform/usage", params={"month": "bad"}, headers=headers)).status_code == 422
    r = await client.get(
        "/platform/usage", params={"month": "2026-07", "tenantId": str(uuid4())}, headers=headers
    )
    assert r.status_code == 404
