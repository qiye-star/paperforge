"""阶段 14 B6：审计日志端点（/platform/audit-logs, /school/audit-logs）。

覆盖：业务池令牌访问平台端点 404；错误参数 RFC7807；筛选（租户/动作/起止时间/操作者）全在 SQL；
分页 ``total`` 为真实总数；学校端强制本校；教师 404。
"""

from __future__ import annotations

from datetime import datetime, timedelta
from uuid import UUID, uuid4

from httpx import AsyncClient
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.audit.repository import SqlAuditRepository
from jianti_adapters.db.models.identity import AuditLog, User
from jianti_core.time import now
from jianti_domains.audit import AuditAction
from tests.api.conftest import OPS_AUD, OPS_ORG, MintTokenFn, SeededTeacher

_repo = SqlAuditRepository()


def _ops(mint_token: MintTokenFn) -> dict[str, str]:
    token = mint_token(sub="u-ops-admin", organization=OPS_ORG, audience=OPS_AUD)
    return {"Authorization": f"Bearer {token}"}


def _biz(mint_token: MintTokenFn, sub: str, tenant_id: UUID | None = None) -> dict[str, str]:
    headers = {"Authorization": f"Bearer {mint_token(sub=sub)}"}
    if tenant_id is not None:
        headers["X-Tenant-Id"] = str(tenant_id)
    return headers


class Seeded:
    """home 三条（最旧到最新 e1,e2,e3），other 两条（e4,e5）；时间戳 base+0..4 分钟。"""

    def __init__(self, base: datetime, admin_id: UUID) -> None:
        self.base = base
        self.admin_id = admin_id


async def _seed(
    session_factory: async_sessionmaker[AsyncSession],
    seeded: SeededTeacher,
    admin: User,
) -> Seeded:
    home, other = seeded.home_tenant.id, seeded.other_tenant.id
    teacher_id, admin_id = seeded.user.id, admin.id
    plan: list[tuple[UUID, UUID | None, AuditAction]] = [
        (home, teacher_id, AuditAction.TENANT_CREATE),
        (home, teacher_id, AuditAction.MEMBER_INVITE),
        (home, admin_id, AuditAction.QUOTA_UPSERT),
        (other, None, AuditAction.TENANT_CREATE),
        (other, admin_id, AuditAction.MEMBER_DISABLE),
    ]
    base = now() - timedelta(hours=1)
    async with session_factory() as session:
        for minute, (tenant_id, actor, action) in enumerate(plan):
            event = await _repo.record(
                session,
                tenant_id=tenant_id,
                actor_user_id=actor,
                actor_pool="biz" if actor else "ops",
                action=action,
                target_type="x",
                target_id=str(minute),
            )
            assert event.id is not None
            await session.execute(
                update(AuditLog)
                .where(AuditLog.id == event.id)
                .values(created_at=base + timedelta(minutes=minute))
            )
        await session.commit()
    return Seeded(base, admin_id)


# ---------------------------------------------------------------------------
# /platform/audit-logs
# ---------------------------------------------------------------------------


async def test_platform_business_pool_token_gets_404(client: AsyncClient, mint_token: MintTokenFn) -> None:
    response = await client.get("/platform/audit-logs", headers=_biz(mint_token, "u-biz-1"))
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_platform_lists_all_newest_first_with_names(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
) -> None:
    await _seed(session_factory, seeded_teacher, seeded_school_admin)
    body = (await client.get("/platform/audit-logs", headers=_ops(mint_token))).json()
    assert body["pagination"] == {"page": 1, "pageSize": 30, "total": 5, "pageCount": 1}
    assert [i["targetId"] for i in body["items"]] == ["4", "3", "2", "1", "0"]
    newest = body["items"][0]
    assert newest["tenantName"] == "示例二中"
    assert newest["actorDisplayName"] == "示例校管"
    assert newest["actorPool"] == "biz"
    system = body["items"][1]
    assert system["actorUserId"] is None and system["actorDisplayName"] is None
    assert system["tenantName"] == "示例二中"


async def test_platform_filter_by_tenant(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
) -> None:
    await _seed(session_factory, seeded_teacher, seeded_school_admin)
    home = seeded_teacher.home_tenant.id
    body = (await client.get(f"/platform/audit-logs?tenantId={home}", headers=_ops(mint_token))).json()
    assert body["pagination"]["total"] == 3
    assert {i["tenantId"] for i in body["items"]} == {str(home)}


async def test_platform_filter_by_action(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
) -> None:
    await _seed(session_factory, seeded_teacher, seeded_school_admin)
    body = (await client.get("/platform/audit-logs?action=tenant.create", headers=_ops(mint_token))).json()
    assert body["pagination"]["total"] == 2
    assert {i["action"] for i in body["items"]} == {"tenant.create"}


async def test_platform_filter_by_actor(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
) -> None:
    await _seed(session_factory, seeded_teacher, seeded_school_admin)
    body = (
        await client.get(
            f"/platform/audit-logs?actorUserId={seeded_teacher.user.id}", headers=_ops(mint_token)
        )
    ).json()
    assert body["pagination"]["total"] == 2
    assert [i["targetId"] for i in body["items"]] == ["1", "0"]
    assert {i["actorUserId"] for i in body["items"]} == {str(seeded_teacher.user.id)}


async def test_platform_since_until_window(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
) -> None:
    seeded = await _seed(session_factory, seeded_teacher, seeded_school_admin)
    since = (seeded.base + timedelta(minutes=1)).isoformat()
    until = (seeded.base + timedelta(minutes=3)).isoformat()
    body = (
        await client.get(
            "/platform/audit-logs", params={"since": since, "until": until}, headers=_ops(mint_token)
        )
    ).json()
    assert body["pagination"]["total"] == 3
    assert [i["targetId"] for i in body["items"]] == ["3", "2", "1"]

    only_until = (
        await client.get(
            "/platform/audit-logs",
            params={"until": (seeded.base + timedelta(minutes=1)).isoformat()},
            headers=_ops(mint_token),
        )
    ).json()
    assert only_until["pagination"]["total"] == 2
    assert [i["targetId"] for i in only_until["items"]] == ["1", "0"]


async def test_platform_total_is_true_total_across_pages(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
) -> None:
    seeded = await _seed(session_factory, seeded_teacher, seeded_school_admin)
    headers = _ops(mint_token)
    until = (seeded.base + timedelta(minutes=3)).isoformat()  # 排除最新一条 -> 4 条
    seen: list[str] = []
    for page, expected_len in ((1, 2), (2, 2), (3, 0)):
        body = (
            await client.get(
                "/platform/audit-logs",
                params={"pageSize": 2, "page": page, "until": until},
                headers=headers,
            )
        ).json()
        assert body["pagination"] == {"page": page, "pageSize": 2, "total": 4, "pageCount": 2}
        assert len(body["items"]) == expected_len
        seen += [i["targetId"] for i in body["items"]]
    assert seen == ["3", "2", "1", "0"]


async def test_platform_invalid_params_are_rfc7807(client: AsyncClient, mint_token: MintTokenFn) -> None:
    headers = _ops(mint_token)
    for query in ("tenantId=not-a-uuid", "actorUserId=zzz", "page=0", "pageSize=101", "since=yesterday"):
        response = await client.get(f"/platform/audit-logs?{query}", headers=headers)
        assert response.status_code == 422, query
        assert response.json()["code"] == "validation_failed", query


async def test_platform_unknown_tenant_filter_is_empty_not_error(
    client: AsyncClient, mint_token: MintTokenFn
) -> None:
    body = (await client.get(f"/platform/audit-logs?tenantId={uuid4()}", headers=_ops(mint_token))).json()
    assert body["items"] == [] and body["pagination"]["total"] == 0


# ---------------------------------------------------------------------------
# /school/audit-logs
# ---------------------------------------------------------------------------


async def test_school_teacher_gets_404(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    response = await client.get(
        "/school/audit-logs",
        headers=_biz(mint_token, seeded_teacher.user.casdoor_id, seeded_teacher.home_tenant.id),
    )
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_school_admin_sees_only_own_tenant_and_ignores_tenant_param(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
) -> None:
    await _seed(session_factory, seeded_teacher, seeded_school_admin)
    home, other = seeded_teacher.home_tenant.id, seeded_teacher.other_tenant.id
    headers = _biz(mint_token, seeded_school_admin.casdoor_id, home)

    body = (await client.get("/school/audit-logs", headers=headers)).json()
    assert body["pagination"]["total"] == 3
    assert {i["tenantId"] for i in body["items"]} == {str(home)}
    assert {i["tenantName"] for i in body["items"]} == {"示例一中"}
    assert [i["targetId"] for i in body["items"]] == ["2", "1", "0"]

    # 试图用 tenantId 越界：参数被忽略，仍只有本校数据。
    response = await client.get(f"/school/audit-logs?tenantId={other}", headers=headers)
    assert response.status_code == 200
    forced = response.json()
    assert forced["pagination"]["total"] == 3
    assert {i["tenantId"] for i in forced["items"]} == {str(home)}


async def test_school_admin_cannot_read_other_tenant_via_header(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
) -> None:
    await _seed(session_factory, seeded_teacher, seeded_school_admin)
    response = await client.get(
        "/school/audit-logs",
        headers=_biz(mint_token, seeded_school_admin.casdoor_id, seeded_teacher.other_tenant.id),
    )
    assert response.status_code == 404


async def test_school_filters_pagination_and_actor(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
) -> None:
    seeded = await _seed(session_factory, seeded_teacher, seeded_school_admin)
    headers = _biz(mint_token, seeded_school_admin.casdoor_id, seeded_teacher.home_tenant.id)

    by_action = (await client.get("/school/audit-logs?action=quota.upsert", headers=headers)).json()
    assert by_action["pagination"]["total"] == 1

    by_actor = (
        await client.get(f"/school/audit-logs?actorUserId={seeded_teacher.user.id}", headers=headers)
    ).json()
    assert by_actor["pagination"]["total"] == 2

    # 另一个租户里也出现过的操作者（校管），只统计本校那一条。
    admin_actor = (
        await client.get(f"/school/audit-logs?actorUserId={seeded.admin_id}", headers=headers)
    ).json()
    assert admin_actor["pagination"]["total"] == 1

    until = (seeded.base + timedelta(minutes=1)).isoformat()
    windowed = (
        await client.get(
            "/school/audit-logs", params={"until": until, "pageSize": 1, "page": 2}, headers=headers
        )
    ).json()
    assert windowed["pagination"] == {"page": 2, "pageSize": 1, "total": 2, "pageCount": 2}
    assert [i["targetId"] for i in windowed["items"]] == ["0"]


async def test_school_invalid_params_are_rfc7807(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
) -> None:
    headers = _biz(mint_token, seeded_school_admin.casdoor_id, seeded_teacher.home_tenant.id)
    response = await client.get("/school/audit-logs?until=nope", headers=headers)
    assert response.status_code == 422
    assert response.json()["code"] == "validation_failed"
