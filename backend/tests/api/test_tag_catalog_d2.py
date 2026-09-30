"""D2：标签目录（``/platform/tag-catalog``、``/school/tag-catalog``）与词表生效。"""

from __future__ import annotations

from uuid import UUID, uuid4

from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.admin.tag_catalog import load_catalog_vocabulary
from jianti_adapters.db.models.bank import QuestionTag, Tag, TagCatalog
from jianti_adapters.db.models.identity import AuditLog
from jianti_core.time import now
from jianti_core.types import PLATFORM_TENANT_ID
from jianti_domains.bank.profile import DEFAULT_PROFILE, allowed_variation_tags
from jianti_domains.ingestion.classification import vocabulary_for
from jianti_domains.taxonomy import preset_tags
from tests.api.conftest import OPS_AUD, OPS_ORG, MintTokenFn, SeededTeacher
from tests.api.test_question_visibility import _document, _question

SessionFactory = async_sessionmaker[AsyncSession]


def _ops(mint_token: MintTokenFn) -> dict[str, str]:
    token = mint_token(sub="u-ops-admin", organization=OPS_ORG, audience=OPS_AUD)
    return {"Authorization": f"Bearer {token}"}


def _as(mint_token: MintTokenFn, casdoor_id: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {mint_token(sub=casdoor_id)}"}


async def _create(
    client: AsyncClient, headers: dict[str, str], name: str, *, prefix: str = "/platform", **extra: object
) -> dict:
    body = {"subject": "数学", "stage": "middle", "name": name, **extra}
    response = await client.post(f"{prefix}/tag-catalog", headers=headers, json=body)
    assert response.status_code == 201, response.text
    return response.json()


async def _use_tag(session_factory: SessionFactory, tenant_id: UUID, name: str) -> None:
    """让 ``tenant_id`` 里的一道题挂上名为 ``name`` 的标签。"""
    async with session_factory() as session:
        document, section = await _document(
            session, tenant_id=tenant_id, name=f"d-{uuid4()}", created_by=None
        )
        question = await _question(session, document, section, "1")
        tag = Tag(tenant_id=tenant_id, name=name)
        session.add(tag)
        await session.flush()
        session.add(QuestionTag(tenant_id=tenant_id, question_id=question.id, tag_id=tag.id))
        await session.commit()


# ── 运营端 CRUD ─────────────────────────────────────────────────────────


async def test_ops_crud_tree_and_ordering(client: AsyncClient, mint_token: MintTokenFn) -> None:
    headers = _ops(mint_token)
    root = await _create(client, headers, "  D2根  ")
    assert root["name"] == "D2根"
    assert root["parentId"] is None
    assert root["retired"] is False and root["readOnly"] is False and root["usageCount"] == 0
    child = await _create(client, headers, "D2子", parentId=root["id"])
    assert child["parentId"] == root["id"]
    second = await _create(client, headers, "D2子二", parentId=root["id"])
    assert second["sortOrder"] == child["sortOrder"] + 1

    reorder = await client.patch(
        f"/platform/tag-catalog/{second['id']}", headers=headers, json={"sortOrder": 0}
    )
    assert reorder.status_code == 200 and reorder.json()["sortOrder"] == 0

    renamed = await client.patch(
        f"/platform/tag-catalog/{child['id']}", headers=headers, json={"name": "D2子改"}
    )
    assert renamed.status_code == 200 and renamed.json()["name"] == "D2子改"

    listing = await client.get(
        "/platform/tag-catalog", headers=headers, params={"subject": "数学", "stage": "middle"}
    )
    assert listing.status_code == 200
    names = [item["name"] for item in listing.json()["items"]]
    assert {"D2根", "D2子改", "D2子二"} <= set(names)
    other_stage = await client.get("/platform/tag-catalog", headers=headers, params={"stage": "primary"})
    assert "D2根" not in [i["name"] for i in other_stage.json()["items"]]

    deleted = await client.delete(f"/platform/tag-catalog/{second['id']}", headers=headers)
    assert deleted.status_code == 204
    assert (await client.delete(f"/platform/tag-catalog/{second['id']}", headers=headers)).status_code == 404


async def test_duplicate_and_invalid_arguments(client: AsyncClient, mint_token: MintTokenFn) -> None:
    headers = _ops(mint_token)
    await _create(client, headers, "D2重名")
    dup = await client.post(
        "/platform/tag-catalog",
        headers=headers,
        json={"subject": "数学", "stage": "middle", "name": " D2重名 "},
    )
    assert dup.status_code == 409 and dup.json()["code"] == "tag_name_taken"
    # 同名不同学段可以
    await _create(client, headers, "D2重名", stage="high")

    bad_subject = await client.post(
        "/platform/tag-catalog", headers=headers, json={"subject": "占卜", "stage": "middle", "name": "x"}
    )
    assert bad_subject.status_code == 422 and bad_subject.json()["code"] == "validation_failed"
    bad_stage = await client.post(
        "/platform/tag-catalog", headers=headers, json={"subject": "数学", "stage": "kinder", "name": "x"}
    )
    assert bad_stage.status_code == 422
    blank = await client.post(
        "/platform/tag-catalog", headers=headers, json={"subject": "数学", "stage": "middle", "name": "  "}
    )
    assert blank.status_code == 422
    missing_parent = await client.post(
        "/platform/tag-catalog",
        headers=headers,
        json={"subject": "数学", "stage": "middle", "name": "D2孤儿", "parentId": str(uuid4())},
    )
    assert missing_parent.status_code == 404
    assert (await client.get("/platform/tag-catalog?subject=占卜", headers=headers)).status_code == 422


async def test_tree_cycle_detection_and_scope_mismatch(client: AsyncClient, mint_token: MintTokenFn) -> None:
    headers = _ops(mint_token)
    a = await _create(client, headers, "D2环A")
    b = await _create(client, headers, "D2环B", parentId=a["id"])
    c = await _create(client, headers, "D2环C", parentId=b["id"])
    for target, parent in ((a, c), (a, b), (a, a)):
        response = await client.patch(
            f"/platform/tag-catalog/{target['id']}", headers=headers, json={"parentId": target_parent(parent)}
        )
        assert response.status_code == 422, (target["name"], parent["name"])
        assert response.json()["code"] == "tag_parent_invalid"
    # 别的学段的上级
    other_stage = await _create(client, headers, "D2高中根", stage="high")
    response = await client.patch(
        f"/platform/tag-catalog/{a['id']}", headers=headers, json={"parentId": other_stage["id"]}
    )
    assert response.status_code == 422 and response.json()["code"] == "tag_parent_invalid"
    # 挪到根：parentId null
    moved = await client.patch(f"/platform/tag-catalog/{c['id']}", headers=headers, json={"parentId": None})
    assert moved.status_code == 200 and moved.json()["parentId"] is None
    # 合法的重新挂靠
    ok = await client.patch(f"/platform/tag-catalog/{a['id']}", headers=headers, json={"parentId": c["id"]})
    assert ok.status_code == 200 and ok.json()["parentId"] == c["id"]


def target_parent(row: dict) -> str:
    return row["id"]


async def test_in_use_protections(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    headers = _ops(mint_token)
    tag = await _create(client, headers, "D2在用")
    await _use_tag(session_factory, seeded_teacher.home_tenant.id, "D2在用")

    listing = await client.get("/platform/tag-catalog", headers=headers, params={"subject": "数学"})
    used = next(i for i in listing.json()["items"] if i["name"] == "D2在用")
    assert used["usageCount"] == 1

    rename = await client.patch(
        f"/platform/tag-catalog/{tag['id']}", headers=headers, json={"name": "D2新名"}
    )
    assert rename.status_code == 409 and rename.json()["code"] == "tag_in_use"
    delete = await client.delete(f"/platform/tag-catalog/{tag['id']}", headers=headers)
    assert delete.status_code == 409 and delete.json()["code"] == "tag_in_use"
    # 改成同名（无变化）不算改名；停用 / 恢复 / 排序 / 上级都可以
    noop = await client.patch(f"/platform/tag-catalog/{tag['id']}", headers=headers, json={"name": "D2在用"})
    assert noop.status_code == 200
    retire = await client.patch(f"/platform/tag-catalog/{tag['id']}", headers=headers, json={"retired": True})
    assert retire.status_code == 200
    assert retire.json()["retired"] is True and retire.json()["retiredAt"] is not None
    unretire = await client.patch(
        f"/platform/tag-catalog/{tag['id']}", headers=headers, json={"retired": False}
    )
    assert unretire.json()["retired"] is False and unretire.json()["retiredAt"] is None


async def test_ops_changes_are_audited_against_platform_tenant(
    client: AsyncClient, mint_token: MintTokenFn, session_factory: SessionFactory
) -> None:
    headers = _ops(mint_token)
    row = await _create(client, headers, "D2审计")
    await client.patch(f"/platform/tag-catalog/{row['id']}", headers=headers, json={"retired": True})
    await client.delete(f"/platform/tag-catalog/{row['id']}", headers=headers)
    async with session_factory() as session:
        logs = (
            (
                await session.execute(
                    select(AuditLog).where(
                        AuditLog.action == "tag_catalog.change", AuditLog.target_id == row["id"]
                    )
                )
            )
            .scalars()
            .all()
        )
    assert len(logs) == 3
    assert {log.tenant_id for log in logs} == {PLATFORM_TENANT_ID}
    assert {log.actor_pool for log in logs} == {"ops"}
    assert sorted(op for log in logs for op in log.detail["ops"]) == ["create", "delete", "retire"]


# ── 校管扩充 ───────────────────────────────────────────────────────────


async def test_school_admin_confinement_merged_view_and_duplicates(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_school_admin,
    session_factory: SessionFactory,
) -> None:
    ops = _ops(mint_token)
    admin = _as(mint_token, seeded_school_admin.casdoor_id)
    platform_row = await _create(client, ops, "D2平台词")
    retired_platform = await _create(client, ops, "D2平台停用")
    await client.patch(f"/platform/tag-catalog/{retired_platform['id']}", headers=ops, json={"retired": True})

    own = await _create(client, admin, "D2校本词", prefix="/school")
    assert own["scope"] == "school" and own["readOnly"] is False

    merged = await client.get("/school/tag-catalog", headers=admin, params={"subject": "数学"})
    assert merged.status_code == 200
    by_name = {i["name"]: i for i in merged.json()["items"]}
    assert by_name["D2平台词"]["readOnly"] is True and by_name["D2平台词"]["scope"] == "platform"
    assert by_name["D2校本词"]["readOnly"] is False
    assert by_name["D2平台停用"]["retired"] is True

    # 与平台同学科学段重名（含已停用的）→ 409
    for name in ("D2平台词", "D2平台停用"):
        dup = await client.post(
            "/school/tag-catalog", headers=admin, json={"subject": "数学", "stage": "middle", "name": name}
        )
        assert dup.status_code == 409 and dup.json()["code"] == "tag_name_taken"
    # 不同学段可以同名
    await _create(client, admin, "D2平台词", prefix="/school", stage="high")

    # 平台行不可动：404
    for method, kwargs in (("PATCH", {"json": {"retired": True}}), ("DELETE", {})):
        response = await client.request(
            method, f"/school/tag-catalog/{platform_row['id']}", headers=admin, **kwargs
        )
        assert response.status_code == 404
    # 校管自己的行：改、停用、删
    patched = await client.patch(f"/school/tag-catalog/{own['id']}", headers=admin, json={"name": "D2校本改"})
    assert patched.status_code == 200 and patched.json()["name"] == "D2校本改"
    assert (await client.delete(f"/school/tag-catalog/{own['id']}", headers=admin)).status_code == 204

    # 学校标签用了就不能改名 / 删除
    used = await _create(client, admin, "D2校本在用", prefix="/school")
    await _use_tag(session_factory, seeded_teacher.home_tenant.id, "D2校本在用")
    assert (
        await client.patch(f"/school/tag-catalog/{used['id']}", headers=admin, json={"name": "D2校本别名"})
    ).json()["code"] == "tag_in_use"
    assert (await client.delete(f"/school/tag-catalog/{used['id']}", headers=admin)).status_code == 409

    async with session_factory() as session:
        logs = (
            (await session.execute(select(AuditLog).where(AuditLog.action == "tag_catalog.change")))
            .scalars()
            .all()
        )
    school_logs = [log for log in logs if log.tenant_id == seeded_teacher.home_tenant.id]
    assert school_logs and all(log.actor_pool == "biz" for log in school_logs)


async def test_other_school_cannot_touch_or_see_a_schools_tags(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_school_admin,
    session_factory: SessionFactory,
) -> None:
    from jianti_adapters.db.enums import MembershipRole, MembershipStatus, UserPool, UserStatus
    from jianti_adapters.db.models.identity import TenantMember, User

    admin = _as(mint_token, seeded_school_admin.casdoor_id)
    mine = await _create(client, admin, "D2仅本校", prefix="/school")
    async with session_factory() as session:
        other_admin = User(
            casdoor_id="u-d2-other-admin",
            email="d2-other@example.com",
            display_name="别校校管",
            pool=UserPool.BIZ,
            status=UserStatus.ACTIVE,
        )
        session.add(other_admin)
        await session.flush()
        session.add(
            TenantMember(
                tenant_id=seeded_teacher.other_tenant.id,
                user_id=other_admin.id,
                role=MembershipRole.SCHOOL_ADMIN,
                status=MembershipStatus.ACTIVE,
            )
        )
        await session.commit()
    other = _as(mint_token, "u-d2-other-admin")
    listing = await client.get("/school/tag-catalog", headers=other)
    assert "D2仅本校" not in [i["name"] for i in listing.json()["items"]]
    assert (
        await client.patch(f"/school/tag-catalog/{mine['id']}", headers=other, json={"retired": True})
    ).status_code == 404
    assert (await client.delete(f"/school/tag-catalog/{mine['id']}", headers=other)).status_code == 404
    # 同名在别校不冲突
    await _create(client, other, "D2仅本校", prefix="/school")


# ── 权限 ────────────────────────────────────────────────────────────────


async def test_pool_and_role_gates(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    biz = {"Authorization": f"Bearer {mint_token()}"}
    ops = _ops(mint_token)
    fake = uuid4()
    for method, path in (
        ("GET", "/platform/tag-catalog"),
        ("POST", "/platform/tag-catalog"),
        ("PATCH", f"/platform/tag-catalog/{fake}"),
        ("DELETE", f"/platform/tag-catalog/{fake}"),
    ):
        response = await client.request(method, path, headers=biz)
        assert response.status_code == 404, path
        assert response.json()["code"] == "not_found"
    # 教师 → /school/tag-catalog 404
    teacher = _as(mint_token, seeded_teacher.user.casdoor_id)
    for method, path in (
        ("GET", "/school/tag-catalog"),
        ("POST", "/school/tag-catalog"),
        ("PATCH", f"/school/tag-catalog/{fake}"),
        ("DELETE", f"/school/tag-catalog/{fake}"),
    ):
        response = await client.request(method, path, headers=teacher)
        assert response.status_code == 404, path
    # 运营令牌没有租户上下文，不能走校管路径
    assert (await client.get("/school/tag-catalog", headers=ops)).status_code in (401, 403, 404)


# ── 词表生效 ────────────────────────────────────────────────────────────


async def _seed_catalog(
    session_factory: SessionFactory,
    rows: list[tuple[UUID, str, str, str, bool]],
) -> None:
    async with session_factory() as session:
        for tenant_id, subject, stage, name, retired in rows:
            session.add(
                TagCatalog(
                    tenant_id=tenant_id,
                    subject=subject,
                    stage=stage,
                    name=name,
                    retired_at=now() if retired else None,
                )
            )
        await session.commit()


async def test_vocabulary_platform_and_own_rows_only_for_matching_subject_stage(
    session_factory: SessionFactory, seeded_teacher: SeededTeacher
) -> None:
    home, other = seeded_teacher.home_tenant.id, seeded_teacher.other_tenant.id
    await _seed_catalog(
        session_factory,
        [
            (PLATFORM_TENANT_ID, "数学", "middle", "V平台加", False),
            (PLATFORM_TENANT_ID, "物理", "middle", "V物理加", False),
            (PLATFORM_TENANT_ID, "数学", "primary", "V小学加", False),
            (PLATFORM_TENANT_ID, "数学", "middle", "V平台停", True),
            (home, "数学", "middle", "V本校加", False),
            (home, "数学", "middle", "V本校停", True),
            (other, "数学", "middle", "V别校加", False),
        ],
    )
    async with session_factory() as session:
        mine = await load_catalog_vocabulary(session, tenant_id=home, stage="middle")
        theirs = await load_catalog_vocabulary(session, tenant_id=other, stage="middle", subject="数学")
    assert {"V平台加", "V本校加"} <= set(mine["数学"].active)
    assert "V小学加" not in mine["数学"].active and "V别校加" not in mine["数学"].active
    assert "V物理加" in mine["物理"].active and "V物理加" not in mine["数学"].active
    assert set(mine["数学"].retired) == {"V平台停", "V本校停"}
    # 别校只看到平台 + 自己，看不到本校的扩充
    assert "V本校加" not in theirs["数学"].active and "V别校加" in theirs["数学"].active
    assert "V平台加" in theirs["数学"].active

    # 词表：预置 ∪ 在用目录名，去掉停用的（预置里的名字被停用也要剔除）
    preset = preset_tags("数学", "middle")[0]
    vocabulary = vocabulary_for("数学", "middle", mine["数学"].active, (*mine["数学"].retired, preset))
    assert "V平台加" in vocabulary and "V本校加" in vocabulary
    assert "V平台停" not in vocabulary and preset not in vocabulary
    variation = allowed_variation_tags(
        "数学", "middle", DEFAULT_PROFILE, mine["数学"].active, (*mine["数学"].retired, preset)
    )
    assert "V平台加" in variation and "V本校停" not in variation and preset not in variation


async def test_retired_name_with_an_active_twin_stays_in_vocabulary(
    session_factory: SessionFactory, seeded_teacher: SeededTeacher
) -> None:
    home = seeded_teacher.home_tenant.id
    await _seed_catalog(
        session_factory,
        [
            (PLATFORM_TENANT_ID, "化学", "high", "V孪生", True),
            (home, "化学", "high", "V孪生", False),
        ],
    )
    async with session_factory() as session:
        vocab = await load_catalog_vocabulary(session, tenant_id=home, stage="high", subject="化学")
    assert "V孪生" in vocab["化学"].active and "V孪生" not in vocab["化学"].retired
