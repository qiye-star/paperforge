"""docs/rebuild/10c 对 ``/usage`` 的增补：summary 的按天序列、去重页数、显示名、已删除桶、零用量卡片，

明细的配置名/教师名；教师仍然只看得到自己的用量。
"""

from __future__ import annotations

from datetime import UTC, datetime
from decimal import Decimal
from typing import Any
from uuid import uuid4

from httpx import AsyncClient

from jianti_adapters.db.models.billing import ModelProfile, UsageRecord
from jianti_adapters.models.config import load_model_gateway_config
from jianti_adapters.models.secret_box import encrypt_secret
from jianti_domains.model_calls import ModelProfileScope, ModelProtocol, UsagePurpose
from tests.api.conftest import MintTokenFn, SeededTeacher

MONTH = "2026-03"


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def _profile(
    session_factory, *, tenant_id, created_by, name: str, enabled: bool = True
) -> ModelProfile:
    ciphertext, iv = encrypt_secret("sk-test-secret-value", load_model_gateway_config())
    async with session_factory() as session:
        row = ModelProfile(
            tenant_id=tenant_id,
            display_name=name,
            provider=ModelProtocol.OPENAI_CHAT_COMPLETIONS,
            scope=ModelProfileScope.PERSONAL,
            base_url="https://api.example.com/v1",
            model="vision-a",
            api_key_ciphertext=ciphertext,
            api_key_iv=iv,
            api_key_mask="sk-***alue",
            created_by=created_by,
            enabled=enabled,
        )
        session.add(row)
        await session.commit()
        await session.refresh(row)
        return row


async def _usage(
    session_factory,
    *,
    tenant_id,
    user_id,
    profile_id,
    created_at: datetime,
    document_id=None,
    page_number: int | None = None,
    cost: str | None = None,
    purpose: UsagePurpose = UsagePurpose.PAGE_EXTRACTION,
) -> None:
    async with session_factory() as session:
        session.add(
            UsageRecord(
                tenant_id=tenant_id,
                user_id=user_id,
                model_profile_id=profile_id,
                scope=ModelProfileScope.PERSONAL,
                purpose=purpose,
                provider="openai-chat-completions",
                model="vision-a",
                document_id=document_id,
                page_number=page_number,
                input_tokens=100,
                output_tokens=20,
                cached_input_tokens=10,
                cached_output_tokens=5,
                cost_cny=Decimal(cost) if cost is not None else None,
                created_at=created_at,
            )
        )
        await session.commit()


async def test_summary_has_daily_series_pages_and_display_names(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, session_factory
) -> None:
    tenant_id, user_id = seeded_teacher.home_tenant.id, seeded_teacher.user.id
    profile = await _profile(session_factory, tenant_id=tenant_id, created_by=user_id, name="我的千问")
    unused = await _profile(session_factory, tenant_id=tenant_id, created_by=user_id, name="备用")
    paper = uuid4()
    common: dict[str, Any] = {
        "tenant_id": tenant_id,
        "user_id": user_id,
        "profile_id": profile.id,
        "document_id": paper,
    }
    await _usage(
        session_factory,
        **common,
        page_number=1,
        cost="0.01",
        created_at=datetime(2026, 3, 1, 15, 59, tzinfo=UTC),
    )
    await _usage(
        session_factory,
        **common,
        page_number=1,
        cost="0.02",
        created_at=datetime(2026, 3, 1, 16, 1, tzinfo=UTC),
    )
    await _usage(
        session_factory,
        **common,
        page_number=2,
        cost="0.03",
        created_at=datetime(2026, 3, 2, 1, 0, tzinfo=UTC),
    )

    response = await client.get(
        f"/usage/summary?month={MONTH}", headers=_auth(mint_token(sub=seeded_teacher.user.casdoor_id))
    )
    assert response.status_code == 200
    body = response.json()
    assert body["today"] is None  # 测试时间不在 2026-03

    by_key = {item["profileKey"]: item for item in body["items"]}
    mine = by_key[str(profile.id)]
    assert (mine["displayName"], mine["deleted"], mine["callCount"], mine["totalTokens"]) == (
        "我的千问",
        False,
        3,
        405,
    )
    assert (mine["processedPages"], mine["pricedPages"]) == (2, 2)
    assert mine["averageCostPerPage"] == 0.03
    assert by_key[str(unused.id)]["totalTokens"] == 0  # 没有用量也出卡片

    # 北京时间：3/1 15:59Z 是 3/1，16:01Z 是 3/2
    assert [(day["date"], [p["tokens"] for p in day["items"]]) for day in body["daily"]] == [
        ("2026-03-01", [135]),
        ("2026-03-02", [270]),
    ]
    assert body["totals"]["costCny"] == 0.06
    assert body["totals"]["processedPages"] == 2


async def test_deleted_profile_usage_lands_in_deleted_bucket(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, session_factory
) -> None:
    tenant_id, user_id = seeded_teacher.home_tenant.id, seeded_teacher.user.id
    await _usage(
        session_factory,
        tenant_id=tenant_id,
        user_id=user_id,
        profile_id=uuid4(),  # 已不存在的配置
        created_at=datetime(2026, 3, 5, tzinfo=UTC),
        cost="0.5",
        purpose=UsagePurpose.CONNECTION_TEST,
    )
    body = (
        await client.get(
            f"/usage/summary?month={MONTH}", headers=_auth(mint_token(sub=seeded_teacher.user.casdoor_id))
        )
    ).json()
    bucket = next(item for item in body["items"] if item["deleted"])
    assert (bucket["profileKey"], bucket["displayName"]) == ("deleted:openai-chat-completions:vision-a", None)
    assert bucket["processedPages"] == 0


async def test_summary_visibility_teacher_only_sees_own_rows(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_second_teacher,
    seeded_school_admin,
    session_factory,
) -> None:
    tenant_id = seeded_teacher.home_tenant.id
    for user in (seeded_teacher.user, seeded_second_teacher):
        await _usage(
            session_factory,
            tenant_id=tenant_id,
            user_id=user.id,
            profile_id=None,
            created_at=datetime(2026, 3, 5, tzinfo=UTC),
        )

    async def calls(sub: str) -> int:
        body = (await client.get(f"/usage/summary?month={MONTH}", headers=_auth(mint_token(sub=sub)))).json()
        return int(body["totals"]["callCount"])

    assert await calls(seeded_teacher.user.casdoor_id) == 1
    assert await calls(seeded_school_admin.casdoor_id) == 2


async def test_usage_records_carry_profile_and_user_names(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, session_factory
) -> None:
    tenant_id, user_id = seeded_teacher.home_tenant.id, seeded_teacher.user.id
    profile = await _profile(session_factory, tenant_id=tenant_id, created_by=user_id, name="我的千问")
    await _usage(
        session_factory,
        tenant_id=tenant_id,
        user_id=user_id,
        profile_id=profile.id,
        created_at=datetime(2026, 3, 5, tzinfo=UTC),
    )
    await _usage(
        session_factory,
        tenant_id=tenant_id,
        user_id=user_id,
        profile_id=uuid4(),
        created_at=datetime(2026, 3, 4, tzinfo=UTC),
    )
    body = (
        await client.get(
            f"/usage?month={MONTH}", headers=_auth(mint_token(sub=seeded_teacher.user.casdoor_id))
        )
    ).json()
    names = [(item["profileDisplayName"], item["userDisplayName"]) for item in body["items"]]
    assert names == [("我的千问", seeded_teacher.user.display_name), (None, seeded_teacher.user.display_name)]
