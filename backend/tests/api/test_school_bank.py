"""校本库（docs/plan/14 C3）的 API 测试：教师共享 / 取消共享、校管列表 / 详情 / 下架、贡献统计。

场景：同校教师 A、B + 校管，另一所学校的校管与教师。断言的核心是 E5 谓词——B 在 A 共享之前看不到、共享之后
看得到（走 ``/bank/overview``、组卷这些真实路径），下架之后又看不到；已进卷的题不受下架影响（R5，见文末
``test_takedown_keeps_existing_papers_readable`` 记录的实际行为）。
"""

from __future__ import annotations

from typing import Any, NamedTuple
from uuid import UUID

import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import (
    DocumentStatus,
    MembershipRole,
    MembershipStatus,
    QuestionStatus,
    QuestionVisibility,
    UserPool,
    UserStatus,
)
from jianti_adapters.db.models.bank import Question, QuestionMergeGroup
from jianti_adapters.db.models.identity import AuditLog, TenantMember, User
from jianti_adapters.db.models.ingestion import Document
from tests.api.conftest import MintTokenFn, SeededTeacher
from tests.api.test_question_visibility import (
    _asset,
    _auth,
    _document,
    _overview_ids,
    _paper_body,
    _question,
)

SessionFactory = async_sessionmaker[AsyncSession]


class BankEnv(NamedTuple):
    home: UUID
    teacher_a: User
    teacher_b: User
    admin: User
    admin_other: User
    teacher_c: User
    #: A 的三道题（doc_a）：a1、a2 已入库；a_pending 待复核。
    a1: UUID
    a2: UUID
    a_pending: UUID
    #: B 的两道题（doc_b）。
    b1: UUID
    b2: UUID
    #: 另一所学校 C 老师的 school 题。
    c1: UUID
    doc_a: UUID
    doc_b: UUID
    a1_asset_key: str


async def _user(session: AsyncSession, tenant_id: UUID, name: str, role: MembershipRole) -> User:
    user = User(
        casdoor_id=f"u-c3-{name}",
        email=f"{name}@example.com",
        display_name=name,
        pool=UserPool.BIZ,
        status=UserStatus.ACTIVE,
    )
    session.add(user)
    await session.flush()
    session.add(TenantMember(tenant_id=tenant_id, user_id=user.id, role=role, status=MembershipStatus.ACTIVE))
    await session.flush()
    return user


@pytest_asyncio.fixture(loop_scope="session")
async def env(
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_second_teacher: User,
    seeded_school_admin: User,
) -> BankEnv:
    home = seeded_teacher.home_tenant.id
    other = seeded_teacher.other_tenant.id
    async with session_factory() as session:
        admin_other = await _user(session, other, "admin-other", MembershipRole.SCHOOL_ADMIN)
        teacher_c = await _user(session, other, "teacher-c", MembershipRole.TEACHER)

        doc_a, sec_a = await _document(session, tenant_id=home, name="A卷", created_by=seeded_teacher.user.id)
        a1 = await _question(session, doc_a, sec_a, "1")
        a1.analysis = "解析 A1"
        a1_key = await _asset(session, a1)
        a2 = await _question(session, doc_a, sec_a, "2")
        a_pending = await _question(session, doc_a, sec_a, "3")
        a_pending.status = QuestionStatus.PENDING

        doc_b, sec_b = await _document(
            session, tenant_id=home, name="B卷", created_by=seeded_second_teacher.id
        )
        b1 = await _question(session, doc_b, sec_b, "1")
        b2 = await _question(session, doc_b, sec_b, "2")

        doc_c, sec_c = await _document(session, tenant_id=other, name="C卷", created_by=teacher_c.id)
        c1 = await _question(session, doc_c, sec_c, "1", visibility=QuestionVisibility.SCHOOL)
        await session.commit()
        return BankEnv(
            home=home,
            teacher_a=seeded_teacher.user,
            teacher_b=seeded_second_teacher,
            admin=seeded_school_admin,
            admin_other=admin_other,
            teacher_c=teacher_c,
            a1=a1.id,
            a2=a2.id,
            a_pending=a_pending.id,
            b1=b1.id,
            b2=b2.id,
            c1=c1.id,
            doc_a=doc_a.id,
            doc_b=doc_b.id,
            a1_asset_key=a1_key,
        )


def _token(mint_token: MintTokenFn, user: User) -> str:
    return mint_token(sub=user.casdoor_id)


async def _share(client: AsyncClient, token: str, ids: list[UUID], visibility: str = "school") -> Any:
    return await client.post(
        "/questions/visibility",
        json={"questionIds": [str(i) for i in ids], "visibility": visibility},
        headers=_auth(token),
    )


async def _visibility_of(session_factory: SessionFactory, question_id: UUID) -> QuestionVisibility:
    async with session_factory() as session:
        value = (
            await session.execute(select(Question.visibility).where(Question.id == question_id))
        ).scalar_one()
        return value


async def _group(
    session_factory: SessionFactory, env: BankEnv, members: list[UUID], main: UUID, fingerprint: str
) -> None:
    async with session_factory() as session:
        group = QuestionMergeGroup(
            tenant_id=env.home, owner_id=env.teacher_a.id, fingerprint=fingerprint, main_question_id=main
        )
        session.add(group)
        await session.flush()
        await session.execute(
            update(Question).where(Question.id.in_(members)).values(merge_group_id=group.id)
        )
        await session.commit()


# ── 教师：共享 / 取消共享 ────────────────────────────────────────────────────────


async def test_share_and_unshare_flow_between_two_teachers(
    client: AsyncClient, mint_token: MintTokenFn, env: BankEnv
) -> None:
    token_a = _token(mint_token, env.teacher_a)
    token_b = _token(mint_token, env.teacher_b)
    assert str(env.a1) not in (await _overview_ids(client, token_b))[0]

    shared = await _share(client, token_a, [env.a1])
    assert shared.status_code == 200, shared.text
    body = shared.json()
    assert body["updated"] == 1
    assert [item["id"] for item in body["items"]] == [str(env.a1)]
    assert body["items"][0]["visibility"] == "school"

    assert str(env.a1) in (await _overview_ids(client, token_b))[0]
    created = await client.post("/papers", json=_paper_body([env.a1]), headers=_auth(token_b))
    assert created.status_code == 201, created.text

    # 幂等：再共享一次不算更新。
    again = await _share(client, token_a, [env.a1])
    assert again.status_code == 200 and again.json()["updated"] == 0

    back = await _share(client, token_a, [env.a1], "private")
    assert back.status_code == 200 and back.json()["updated"] == 1
    assert str(env.a1) not in (await _overview_ids(client, token_b))[0]
    # A 自己始终看得到。
    assert str(env.a1) in (await _overview_ids(client, token_a))[0]


async def test_non_owner_cannot_share_and_batch_is_all_or_nothing(
    client: AsyncClient, mint_token: MintTokenFn, env: BankEnv, session_factory: SessionFactory
) -> None:
    token_b = _token(mint_token, env.teacher_b)
    denied = await _share(client, token_b, [env.a1])
    assert denied.status_code == 404
    assert denied.json()["code"] == "not_found"

    mixed = await _share(client, token_b, [env.b1, env.a1])
    assert mixed.status_code == 404
    assert await _visibility_of(session_factory, env.b1) == QuestionVisibility.PRIVATE
    assert await _visibility_of(session_factory, env.a1) == QuestionVisibility.PRIVATE

    # 不存在的、别校的题同样 404。
    from uuid import uuid4

    assert (await _share(client, token_b, [uuid4()])).status_code == 404
    assert (await _share(client, token_b, [env.c1])).status_code == 404


async def test_school_admin_and_student_cannot_use_teacher_share_on_others_questions(
    client: AsyncClient, mint_token: MintTokenFn, env: BankEnv
) -> None:
    # 校管有 QUESTION_SHARE_SCHOOL，但题不是他创建的 → 404（资源级判断）。
    response = await _share(client, _token(mint_token, env.admin), [env.a1])
    assert response.status_code == 404


async def test_only_in_bank_questions_can_be_shared(
    client: AsyncClient, mint_token: MintTokenFn, env: BankEnv, session_factory: SessionFactory
) -> None:
    token_a = _token(mint_token, env.teacher_a)
    response = await _share(client, token_a, [env.a1, env.a_pending])
    assert response.status_code == 422, response.text
    body = response.json()
    assert body["code"] == "question_not_in_bank"
    assert body["extra"]["questionIds"] == [str(env.a_pending)]
    # 整批不动。
    assert await _visibility_of(session_factory, env.a1) == QuestionVisibility.PRIVATE

    # 文档未完成审核 → 同样不算入库。
    async with session_factory() as session:
        await session.execute(
            update(Document).where(Document.id == env.doc_a).values(status=DocumentStatus.REVIEWING)
        )
        await session.commit()
    response = await _share(client, token_a, [env.a1])
    assert response.status_code == 422
    assert response.json()["code"] == "question_not_in_bank"

    # 取消共享不要求入库。
    assert (await _share(client, token_a, [env.a_pending], "private")).status_code == 200


async def test_share_validates_the_request_shape(
    client: AsyncClient, mint_token: MintTokenFn, env: BankEnv
) -> None:
    token_a = _token(mint_token, env.teacher_a)
    empty = await client.post(
        "/questions/visibility", json={"questionIds": [], "visibility": "school"}, headers=_auth(token_a)
    )
    assert empty.status_code == 422
    public = await client.post(
        "/questions/visibility",
        json={"questionIds": [str(env.a1)], "visibility": "public"},
        headers=_auth(token_a),
    )
    assert public.status_code == 422
    too_many = await client.post(
        "/questions/visibility",
        json={"questionIds": [str(UUID(int=i + 1)) for i in range(201)], "visibility": "school"},
        headers=_auth(token_a),
    )
    assert too_many.status_code == 422


async def test_sharing_expands_to_the_callers_own_group_members_only(
    client: AsyncClient, mint_token: MintTokenFn, env: BankEnv, session_factory: SessionFactory
) -> None:
    # 组 1：a1（主版本）+ a2（都是 A 的）+ b1（B 的）。
    await _group(session_factory, env, [env.a1, env.a2, env.b1], env.a1, "1" * 64)
    token_a = _token(mint_token, env.teacher_a)
    response = await _share(client, token_a, [env.a1])
    assert response.status_code == 200, response.text
    assert response.json()["updated"] == 2
    assert {item["id"] for item in response.json()["items"]} == {str(env.a1), str(env.a2)}
    assert await _visibility_of(session_factory, env.b1) == QuestionVisibility.PRIVATE

    # B 点名共享自己那份：只动 B 的。
    token_b = _token(mint_token, env.teacher_b)
    response = await _share(client, token_b, [env.b1])
    assert response.status_code == 200 and response.json()["updated"] == 1
    assert [item["id"] for item in response.json()["items"]] == [str(env.b1)]


# ── 校管：列表 / 详情 ────────────────────────────────────────────────────────────


async def _share_directly(session_factory: SessionFactory, ids: list[UUID]) -> None:
    async with session_factory() as session:
        await session.execute(
            update(Question).where(Question.id.in_(ids)).values(visibility=QuestionVisibility.SCHOOL)
        )
        await session.commit()


async def test_admin_list_filters_pagination_and_fields(
    client: AsyncClient, mint_token: MintTokenFn, env: BankEnv, session_factory: SessionFactory
) -> None:
    async with session_factory() as session:
        await session.execute(
            update(Question).where(Question.id == env.b1).values(stem="二次函数的图像 100%")
        )
        await session.commit()
    await _share_directly(session_factory, [env.a1, env.a2, env.b1])
    token = _token(mint_token, env.admin)

    listed = await client.get("/school/questions", headers=_auth(token))
    assert listed.status_code == 200, listed.text
    body = listed.json()
    assert body["pagination"]["total"] == 3
    assert {item["id"] for item in body["items"]} == {str(env.a1), str(env.a2), str(env.b1)}
    by_id = {item["id"]: item for item in body["items"]}
    item = by_id[str(env.a1)]
    assert item["creatorId"] == str(env.teacher_a.id)
    assert item["creatorName"] == env.teacher_a.display_name
    assert item["type"] == "single"
    assert item["stemPreview"].startswith("A卷")
    assert item["subject"] == "数学" and item["grade"] == "初二"
    assert item["sharedAt"]
    # 别校的 school 题、自己校里没共享的题都不在。
    assert str(env.c1) not in by_id and str(env.b2) not in by_id

    by_teacher = await client.get(
        "/school/questions", params={"teacherId": str(env.teacher_b.id)}, headers=_auth(token)
    )
    assert [i["id"] for i in by_teacher.json()["items"]] == [str(env.b1)]

    keyword = await client.get("/school/questions", params={"q": "二次函数"}, headers=_auth(token))
    assert [i["id"] for i in keyword.json()["items"]] == [str(env.b1)]
    # ``%`` 当字面量：只命中带 100% 的题干。
    literal = await client.get("/school/questions", params={"q": "100%"}, headers=_auth(token))
    assert [i["id"] for i in literal.json()["items"]] == [str(env.b1)]
    wildcard = await client.get("/school/questions", params={"q": "%"}, headers=_auth(token))
    assert [i["id"] for i in wildcard.json()["items"]] == [str(env.b1)]

    subject = await client.get("/school/questions", params={"subject": "物理"}, headers=_auth(token))
    assert subject.json()["items"] == [] and subject.json()["pagination"]["total"] == 0
    stage = await client.get("/school/questions", params={"stage": "middle"}, headers=_auth(token))
    assert stage.json()["pagination"]["total"] == 3

    page1 = await client.get("/school/questions", params={"pageSize": 2, "page": 1}, headers=_auth(token))
    page2 = await client.get("/school/questions", params={"pageSize": 2, "page": 2}, headers=_auth(token))
    assert page1.json()["pagination"] == {"page": 1, "pageSize": 2, "total": 3, "pageCount": 2}
    ids = [i["id"] for i in page1.json()["items"]] + [i["id"] for i in page2.json()["items"]]
    assert len(ids) == 3 and set(ids) == set(by_id)

    assert (
        await client.get("/school/questions", params={"pageSize": 101}, headers=_auth(token))
    ).status_code == 422


async def test_admin_list_counts_a_merge_group_once(
    client: AsyncClient, mint_token: MintTokenFn, env: BankEnv, session_factory: SessionFactory
) -> None:
    await _group(session_factory, env, [env.a1, env.b1], env.a1, "2" * 64)
    await _share_directly(session_factory, [env.a1, env.b1])
    token = _token(mint_token, env.admin)
    body = (await client.get("/school/questions", headers=_auth(token))).json()
    assert [i["id"] for i in body["items"]] == [str(env.a1)]
    assert body["pagination"]["total"] == 1

    # 主版本没共享、只有 B 的成员共享了：B 的成员顶上成为卡片（与教师题库看到的一致）。
    await update_visibility(session_factory, env.a1, QuestionVisibility.PRIVATE)
    body = (await client.get("/school/questions", headers=_auth(token))).json()
    assert [i["id"] for i in body["items"]] == [str(env.b1)]


async def update_visibility(
    session_factory: SessionFactory, question_id: UUID, value: QuestionVisibility
) -> None:
    async with session_factory() as session:
        await session.execute(update(Question).where(Question.id == question_id).values(visibility=value))
        await session.commit()


async def test_admin_question_detail_includes_answer_analysis_and_assets(
    client: AsyncClient, mint_token: MintTokenFn, env: BankEnv, session_factory: SessionFactory
) -> None:
    token = _token(mint_token, env.admin)
    # 私人题：校管看不到。
    assert (await client.get(f"/school/questions/{env.a1}", headers=_auth(token))).status_code == 404

    await _share_directly(session_factory, [env.a1])
    detail = await client.get(f"/school/questions/{env.a1}", headers=_auth(token))
    assert detail.status_code == 200, detail.text
    body = detail.json()
    assert body["id"] == str(env.a1)
    assert body["answer"] == "A" and body["analysis"] == "解析 A1"
    assert body["options"][0]["key"] == "A"
    assert body["creatorName"] == env.teacher_a.display_name
    assert body["visibility"] == "school"
    [asset] = body["assets"]
    assert asset["imageUrl"]

    # 别校的校管、教师：404。
    assert (
        await client.get(f"/school/questions/{env.a1}", headers=_auth(_token(mint_token, env.admin_other)))
    ).status_code == 404
    assert (
        await client.get(f"/school/questions/{env.a1}", headers=_auth(_token(mint_token, env.teacher_b)))
    ).status_code == 404
    assert (await client.get(f"/school/questions/{env.c1}", headers=_auth(token))).status_code == 404


async def test_teachers_get_404_on_every_school_endpoint(
    client: AsyncClient, mint_token: MintTokenFn, env: BankEnv, session_factory: SessionFactory
) -> None:
    await _share_directly(session_factory, [env.a1])
    for user in (env.teacher_a, env.teacher_b):
        headers = _auth(_token(mint_token, user))
        assert (await client.get("/school/questions", headers=headers)).status_code == 404
        assert (await client.get(f"/school/questions/{env.a1}", headers=headers)).status_code == 404
        assert (await client.get("/school/contributions", headers=headers)).status_code == 404
        takedown = await client.post(
            "/school/questions/takedown", json={"questionIds": [str(env.a1)]}, headers=headers
        )
        assert takedown.status_code == 404
    assert await _visibility_of(session_factory, env.a1) == QuestionVisibility.SCHOOL


# ── 校管：下架 ──────────────────────────────────────────────────────────────────


async def test_takedown_hides_the_question_from_teachers_again_and_audits(
    client: AsyncClient, mint_token: MintTokenFn, env: BankEnv, session_factory: SessionFactory
) -> None:
    token_a = _token(mint_token, env.teacher_a)
    token_b = _token(mint_token, env.teacher_b)
    admin = _auth(_token(mint_token, env.admin))
    assert (await _share(client, token_a, [env.a1, env.a2])).status_code == 200
    assert str(env.a1) in (await _overview_ids(client, token_b))[0]

    response = await client.post(
        "/school/questions/takedown",
        json={"questionIds": [str(env.a1)], "reason": "  超纲  "},
        headers=admin,
    )
    assert response.status_code == 200, response.text
    assert response.json() == {"takenDown": 1, "questionIds": [str(env.a1)]}

    ids_b = (await _overview_ids(client, token_b))[0]
    assert str(env.a1) not in ids_b and str(env.a2) in ids_b
    assert await _visibility_of(session_factory, env.a1) == QuestionVisibility.PRIVATE
    # 不删：A 仍然看得到、题目行仍在。
    assert str(env.a1) in (await _overview_ids(client, token_a))[0]
    listed = (await client.get("/school/questions", headers=admin)).json()
    assert [i["id"] for i in listed["items"]] == [str(env.a2)]

    async with session_factory() as session:
        [log] = (
            (await session.execute(select(AuditLog).where(AuditLog.action == "school_question.takedown")))
            .scalars()
            .all()
        )
        assert log.tenant_id == env.home
        assert log.actor_user_id == env.admin.id
        assert log.detail["count"] == 1 and log.detail["reason"] == "超纲"
        assert log.detail["questionIds"] == [str(env.a1)]

    # 已经是私人 → 整批 404，且不留审计。
    again = await client.post(
        "/school/questions/takedown", json={"questionIds": [str(env.a1)]}, headers=admin
    )
    assert again.status_code == 404
    mixed = await client.post(
        "/school/questions/takedown", json={"questionIds": [str(env.a2), str(env.b1)]}, headers=admin
    )
    assert mixed.status_code == 404
    assert await _visibility_of(session_factory, env.a2) == QuestionVisibility.SCHOOL
    async with session_factory() as session:
        count = (
            await session.execute(
                select(func.count())
                .select_from(AuditLog)
                .where(AuditLog.action == "school_question.takedown")
            )
        ).scalar_one()
        assert count == 1


async def test_takedown_and_list_are_tenant_isolated(
    client: AsyncClient, mint_token: MintTokenFn, env: BankEnv, session_factory: SessionFactory
) -> None:
    await _share_directly(session_factory, [env.a1])
    other_admin = _auth(_token(mint_token, env.admin_other))

    listed = await client.get("/school/questions", headers=other_admin)
    assert listed.status_code == 200
    # 别校校管只看得到自己学校的 c1。
    assert [i["id"] for i in listed.json()["items"]] == [str(env.c1)]

    cross = await client.post(
        "/school/questions/takedown", json={"questionIds": [str(env.a1)]}, headers=other_admin
    )
    assert cross.status_code == 404
    assert await _visibility_of(session_factory, env.a1) == QuestionVisibility.SCHOOL

    # 本校校管也动不了别校的。
    admin = _auth(_token(mint_token, env.admin))
    assert (
        await client.post("/school/questions/takedown", json={"questionIds": [str(env.c1)]}, headers=admin)
    ).status_code == 404
    assert await _visibility_of(session_factory, env.c1) == QuestionVisibility.SCHOOL

    contributions = (await client.get("/school/contributions", headers=other_admin)).json()["items"]
    assert {item["userId"] for item in contributions} == {str(env.admin_other.id), str(env.teacher_c.id)}


async def test_takedown_request_shape(client: AsyncClient, mint_token: MintTokenFn, env: BankEnv) -> None:
    admin = _auth(_token(mint_token, env.admin))
    assert (
        await client.post("/school/questions/takedown", json={"questionIds": []}, headers=admin)
    ).status_code == 422
    too_long = await client.post(
        "/school/questions/takedown",
        json={"questionIds": [str(env.a1)], "reason": "x" * 501},
        headers=admin,
    )
    assert too_long.status_code == 422


async def test_takedown_keeps_existing_papers_readable(
    client: AsyncClient, mint_token: MintTokenFn, env: BankEnv
) -> None:
    """R5 的实际行为（C3 核对）：下架只改 ``visibility``，已进卷的题读取只看租户，不看可见性。

    - 题目自己的创建者 A：卷照常打开 / 打印，题目仍是题库卡片（``inBank`` true）；
    - 别的老师 B 已经组进卷的：卷照常打开 / 保存 / 打印，但下架后 B 的题库里没有它（``inBank`` false），
      新卷不能再选（422 ``paper_question_unavailable``）。
    """
    token_a = _token(mint_token, env.teacher_a)
    token_b = _token(mint_token, env.teacher_b)
    admin = _auth(_token(mint_token, env.admin))
    assert (await _share(client, token_a, [env.a1])).status_code == 200
    paper_a = (await client.post("/papers", json=_paper_body([env.a1]), headers=_auth(token_a))).json()["id"]
    paper_b = (await client.post("/papers", json=_paper_body([env.a1]), headers=_auth(token_b))).json()["id"]

    down = await client.post("/school/questions/takedown", json={"questionIds": [str(env.a1)]}, headers=admin)
    assert down.status_code == 200

    opened_a = await client.get(f"/papers/{paper_a}", headers=_auth(token_a))
    assert opened_a.status_code == 200
    assert opened_a.json()["items"][0]["question"]["id"] == str(env.a1)
    assert opened_a.json()["items"][0]["inBank"] is True
    assert (await client.get(f"/papers/{paper_a}/print-data", headers=_auth(token_a))).status_code == 200

    opened_b = await client.get(f"/papers/{paper_b}", headers=_auth(token_b))
    assert opened_b.status_code == 200
    [item] = opened_b.json()["items"]
    assert item["question"]["id"] == str(env.a1)
    assert item["inBank"] is False
    assert (await client.get(f"/papers/{paper_b}/print-data", headers=_auth(token_b))).status_code == 200
    saved = await client.put(f"/papers/{paper_b}", json=_paper_body([env.a1]), headers=_auth(token_b))
    assert saved.status_code == 200, saved.text

    fresh = await client.post("/papers", json=_paper_body([env.a1]), headers=_auth(token_b))
    assert fresh.status_code == 422
    assert fresh.json()["code"] == "paper_question_unavailable"


# ── 校管：贡献统计 ──────────────────────────────────────────────────────────────


async def test_contributions_match_direct_sql(
    client: AsyncClient, mint_token: MintTokenFn, env: BankEnv, session_factory: SessionFactory
) -> None:
    await _share_directly(session_factory, [env.a1, env.b1])
    admin = _auth(_token(mint_token, env.admin))
    body = (await client.get("/school/contributions", headers=admin)).json()
    got = {item["userId"]: (item["sharedCount"], item["approvedCount"]) for item in body["items"]}
    # 成员：A、B、校管；别校的人不在。
    assert set(got) == {str(env.teacher_a.id), str(env.teacher_b.id), str(env.admin.id)}
    assert {item["displayName"] for item in body["items"]} >= {env.teacher_a.display_name}

    async with session_factory() as session:
        creator = func.coalesce(Question.created_by, Document.created_by)
        rows = (
            await session.execute(
                select(
                    creator,
                    func.count().filter(Question.visibility == QuestionVisibility.SCHOOL),
                    func.count(),
                )
                .join(Document, Document.id == Question.document_id)
                .where(
                    Question.tenant_id == env.home,
                    Question.status == QuestionStatus.APPROVED,
                    Document.status == DocumentStatus.COMPLETE,
                )
                .group_by(creator)
            )
        ).all()
    expected = {str(user_id): (shared, approved) for user_id, shared, approved in rows}
    assert got[str(env.teacher_a.id)] == expected[str(env.teacher_a.id)] == (1, 2)
    assert got[str(env.teacher_b.id)] == expected[str(env.teacher_b.id)] == (1, 2)
    assert got[str(env.admin.id)] == (0, 0)
    assert (
        await client.get("/school/contributions", headers=_auth(_token(mint_token, env.teacher_a)))
    ).status_code == 404
