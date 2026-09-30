"""题目溯源（docs/plan/14 R3，决策 53）的 API 回归。

完整链：上传 → 入库 → 经端点共享（写审计）→ 运营采纳 → 两所学校的试卷 + 一份作业引用公共题。
断言三个视角：待采纳池详情 / 公共题详情（运营，看得到学校名）与校本库详情（校管，不含任何别校信息）。
"""

from __future__ import annotations

from typing import Any, NamedTuple
from uuid import UUID

import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import (
    MembershipRole,
    MembershipStatus,
    RegionPart,
    UserPool,
    UserStatus,
)
from jianti_adapters.db.models.bank import Question, QuestionRegion
from jianti_adapters.db.models.identity import AuditLog, TenantMember, User
from tests.api.conftest import OPS_AUD, OPS_ORG, MintTokenFn, SeededTeacher
from tests.api.test_question_visibility import (
    BBOX,
    _auth,
    _document,
    _paper_body,
    _question,
)

SessionFactory = async_sessionmaker[AsyncSession]


class Env(NamedTuple):
    home: UUID
    other: UUID
    teacher_a: User
    teacher_c: User
    admin: User
    admin_other: User
    q1: UUID
    q2: UUID
    private_q: UUID
    document_id: UUID


def _ops(mint_token: MintTokenFn) -> dict[str, str]:
    return _auth(mint_token(sub="u-ops-trace", organization=OPS_ORG, audience=OPS_AUD))


async def _member(session: AsyncSession, tenant_id: UUID, name: str, role: MembershipRole) -> User:
    user = User(
        casdoor_id=f"u-trace-{name}",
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
    session_factory: SessionFactory, seeded_teacher: SeededTeacher, seeded_school_admin: User
) -> Env:
    home = seeded_teacher.home_tenant.id
    other = seeded_teacher.other_tenant.id
    async with session_factory() as session:
        teacher_c = await _member(session, other, "teacher-c", MembershipRole.TEACHER)
        admin_other = await _member(session, other, "admin-other", MembershipRole.SCHOOL_ADMIN)
        document, section = await _document(
            session, tenant_id=home, name="期中卷", created_by=seeded_teacher.user.id
        )
        q1 = await _question(session, document, section, "3", created_by=seeded_teacher.user.id)
        q2 = await _question(session, document, section, "4", created_by=seeded_teacher.user.id)
        private_q = await _question(session, document, section, "5", created_by=seeded_teacher.user.id)
        session.add(
            QuestionRegion(
                tenant_id=home, question_id=q1.id, page_number=3, bbox=BBOX, part=RegionPart.QUESTION
            )
        )
        session.add(
            QuestionRegion(
                tenant_id=home, question_id=q1.id, page_number=2, bbox=BBOX, part=RegionPart.ANSWER
            )
        )
        await session.commit()
        return Env(
            home=home,
            other=other,
            teacher_a=seeded_teacher.user,
            teacher_c=teacher_c,
            admin=seeded_school_admin,
            admin_other=admin_other,
            q1=q1.id,
            q2=q2.id,
            private_q=private_q.id,
            document_id=document.id,
        )


async def _share(
    client: AsyncClient, mint_token: MintTokenFn, env: Env, ids: list[UUID], visibility: str = "school"
) -> None:
    response = await client.post(
        "/questions/visibility",
        json={"questionIds": [str(i) for i in ids], "visibility": visibility},
        headers=_auth(mint_token(sub=env.teacher_a.casdoor_id)),
    )
    assert response.status_code == 200, response.text


async def _adopt(client: AsyncClient, mint_token: MintTokenFn, source: UUID) -> UUID:
    response = await client.post(
        "/platform/public-questions/adopt",
        json={"questionIds": [str(source)]},
        headers=_ops(mint_token),
    )
    assert response.status_code == 200, response.text
    [result] = response.json()["results"]
    assert result["status"] in ("adopted", "already_adopted"), result
    return UUID(result["publicQuestionId"])


def _keys(trace: dict[str, Any]) -> list[str]:
    return [step["key"] for step in trace["steps"]]


def _step(trace: dict[str, Any], key: str) -> dict[str, Any]:
    [step] = [s for s in trace["steps"] if s["key"] == key]
    return step


# ── 审计 ──────────────────────────────────────────────────────────────────────


async def test_share_and_unshare_write_one_audit_row_per_changed_question(
    client: AsyncClient, mint_token: MintTokenFn, env: Env, session_factory: SessionFactory
) -> None:
    await _share(client, mint_token, env, [env.q1, env.q2])
    await _share(client, mint_token, env, [env.q1, env.q2])  # 幂等：没有新变化，没有新审计
    await _share(client, mint_token, env, [env.q2], "private")

    async with session_factory() as session:
        rows = (
            (
                await session.execute(
                    select(AuditLog).where(AuditLog.action.like("question.%")).order_by(AuditLog.created_at)
                )
            )
            .scalars()
            .all()
        )
    shares = [r for r in rows if r.action == "question.share"]
    unshares = [r for r in rows if r.action == "question.unshare"]
    assert {r.target_id for r in shares} == {str(env.q1), str(env.q2)}
    assert [r.target_id for r in unshares] == [str(env.q2)]
    assert len(shares) == 2
    for row in rows:
        assert row.tenant_id == env.home
        assert row.target_type == "question"
        assert row.actor_user_id == env.teacher_a.id
        assert row.actor_pool == "biz"
    assert all(r.detail == {"count": 2} for r in shares)
    assert unshares[0].detail == {"count": 1}


# ── 运营：待采纳池详情 → 采纳 → 公共题详情 ────────────────────────────────────────


async def test_full_chain_across_pool_and_public_views(
    client: AsyncClient,
    mint_token: MintTokenFn,
    env: Env,
    session_factory: SessionFactory,
    seeded_class: Any,
) -> None:
    await _share(client, mint_token, env, [env.q1])

    # 待采纳池详情：未采纳。
    pool = await client.get(f"/platform/school-questions/{env.q1}", headers=_ops(mint_token))
    assert pool.status_code == 200, pool.text
    body = pool.json()
    assert body["tenantName"] == "示例一中"
    assert body["adoptedQuestionId"] is None
    assert body["stem"] and body["answer"] == "A" and body["options"]
    assert _keys(body["trace"]) == ["source_school", "uploaded", "reviewed", "shared"]
    assert _step(body["trace"], "source_school")["detail"]["schoolName"] == "示例一中"
    uploaded = _step(body["trace"], "uploaded")
    assert uploaded["actor"] == "示例教师"
    assert uploaded["detail"] == {
        "documentName": "期中卷",
        "documentId": str(env.document_id),
        "sectionName": "第一节",
        "questionNumber": "3",
        "pageNumber": 3,
        "schoolName": None,
        "paperCount": None,
        "assignmentCount": None,
        "schoolCount": None,
        "sourceDeleted": None,
    }
    shared = _step(body["trace"], "shared")
    assert shared["actor"] == "示例教师"
    assert _step(body["trace"], "uploaded")["at"] <= _step(body["trace"], "reviewed")["at"] <= shared["at"]
    assert body["trace"]["references"]["totalPapers"] == 0

    # 采纳。
    public_id = await _adopt(client, mint_token, env.q1)

    # 两所学校的试卷、一份作业引用公共题。
    for sub in (env.teacher_a.casdoor_id, env.teacher_c.casdoor_id):
        created = await client.post(
            "/papers", json=_paper_body([public_id]), headers=_auth(mint_token(sub=sub))
        )
        assert created.status_code == 201, created.text
        paper_id = created.json()["id"]
    token_a = mint_token(sub=env.teacher_a.casdoor_id)
    paper_a = await client.post("/papers", json=_paper_body([public_id]), headers=_auth(token_a))
    assignment = await client.post(
        "/assignments",
        json={
            "paperId": paper_a.json()["id"],
            "title": "公共题作业",
            "classIds": [str(seeded_class.id)],
            "answerMode": "both",
        },
        headers=_auth(token_a),
    )
    assert assignment.status_code == 201, assignment.text
    assert paper_id

    # 池详情（已采纳）：多了 adopted、referenced。
    pool = await client.get(f"/platform/school-questions/{env.q1}", headers=_ops(mint_token))
    assert pool.json()["adoptedQuestionId"] == str(public_id)
    assert _keys(pool.json()["trace"]) == [
        "source_school", "uploaded", "reviewed", "shared", "adopted", "referenced",
    ]  # fmt: skip

    detail = await client.get(f"/platform/public-questions/{public_id}", headers=_ops(mint_token))
    assert detail.status_code == 200, detail.text
    trace = detail.json()["trace"]
    assert _keys(trace) == ["source_school", "uploaded", "reviewed", "shared", "adopted", "referenced"]
    adopted = _step(trace, "adopted")
    assert adopted["detail"]["sourceDeleted"] is False
    assert adopted["at"] is not None
    assert adopted["at"] >= _step(trace, "shared")["at"]
    referenced = _step(trace, "referenced")
    assert referenced["detail"]["paperCount"] == 3
    assert referenced["detail"]["assignmentCount"] == 1
    assert referenced["detail"]["schoolCount"] == 2
    refs = trace["references"]
    assert refs["totalPapers"] == 3
    assert refs["totalAssignments"] == 1
    assert {p["tenantName"] for p in refs["papers"]} == {"示例一中", "示例二中"}
    assert {p["creatorName"] for p in refs["papers"]} == {"示例教师", "teacher-c"}
    assert refs["assignments"][0]["tenantName"] == "示例一中"
    assert refs["assignments"][0]["title"] == "公共题作业"


async def test_public_question_whose_source_was_deleted_keeps_adopted_step(
    client: AsyncClient, mint_token: MintTokenFn, env: Env, session_factory: SessionFactory
) -> None:
    await _share(client, mint_token, env, [env.q2])
    public_id = await _adopt(client, mint_token, env.q2)
    async with session_factory() as session:
        await session.execute(delete(Question).where(Question.id == env.q2))
        await session.commit()

    detail = await client.get(f"/platform/public-questions/{public_id}", headers=_ops(mint_token))
    assert detail.status_code == 200, detail.text
    trace = detail.json()["trace"]
    assert _keys(trace) == ["adopted"]
    assert trace["steps"][0]["detail"]["sourceDeleted"] is True
    assert trace["steps"][0]["at"] is not None


# ── 校管：只含本校信息 ────────────────────────────────────────────────────────────


async def test_school_view_has_own_chain_and_leaks_no_other_tenant(
    client: AsyncClient, mint_token: MintTokenFn, env: Env, seeded_class: Any
) -> None:
    await _share(client, mint_token, env, [env.q1])
    public_id = await _adopt(client, mint_token, env.q1)
    # 别校的试卷引用公共题；本校的试卷引用源题本身。
    other = await client.post(
        "/papers",
        json=_paper_body([public_id]),
        headers=_auth(mint_token(sub=env.teacher_c.casdoor_id)),
    )
    assert other.status_code == 201, other.text
    own = await client.post(
        "/papers",
        json=_paper_body([env.q1]),
        headers=_auth(mint_token(sub=env.teacher_a.casdoor_id)),
    )
    assert own.status_code == 201, own.text

    response = await client.get(
        f"/school/questions/{env.q1}", headers=_auth(mint_token(sub=env.admin.casdoor_id))
    )
    assert response.status_code == 200, response.text
    body = response.json()
    trace = body["trace"]
    assert _keys(trace) == ["uploaded", "reviewed", "shared", "referenced"]
    assert _step(trace, "referenced")["detail"]["paperCount"] == 1
    assert _step(trace, "referenced")["detail"]["schoolCount"] is None
    assert trace["references"]["totalPapers"] == 1
    [paper] = trace["references"]["papers"]
    assert paper["paperId"] == own.json()["id"]
    assert paper["tenantName"] is None
    assert paper["creatorName"] == "示例教师"
    assert trace["references"]["totalAssignments"] == 0
    # 整个响应里没有别校 / 平台的名字与 id。
    for marker in ("示例二中", "teacher-c", str(env.other), other.json()["id"], "公共题库", str(public_id)):
        assert marker not in response.text, marker
    assert "schoolName" in response.text  # 字段在，值为 null
    assert _step(trace, "uploaded")["detail"]["schoolName"] is None


async def test_school_detail_for_unshared_or_foreign_question_is_404(
    client: AsyncClient, mint_token: MintTokenFn, env: Env
) -> None:
    await _share(client, mint_token, env, [env.q1])
    assert (
        await client.get(
            f"/school/questions/{env.private_q}", headers=_auth(mint_token(sub=env.admin.casdoor_id))
        )
    ).status_code == 404
    assert (
        await client.get(
            f"/school/questions/{env.q1}", headers=_auth(mint_token(sub=env.admin_other.casdoor_id))
        )
    ).status_code == 404


# ── 运营端授权与形状 ─────────────────────────────────────────────────────────────


async def test_pool_detail_is_ops_only_and_hides_private_platform_and_missing(
    client: AsyncClient, mint_token: MintTokenFn, env: Env
) -> None:
    await _share(client, mint_token, env, [env.q1])
    public_id = await _adopt(client, mint_token, env.q1)
    biz = _auth(mint_token(sub=env.teacher_a.casdoor_id))
    assert (await client.get(f"/platform/school-questions/{env.q1}", headers=biz)).status_code == 404
    ops = _ops(mint_token)
    for missing in (env.private_q, public_id, UUID(int=1)):
        response = await client.get(f"/platform/school-questions/{missing}", headers=ops)
        assert response.status_code == 404, missing
    bad = await client.get("/platform/school-questions/not-a-uuid", headers=ops)
    assert bad.status_code == 422
    assert bad.headers["content-type"].startswith("application/problem+json")


async def test_lists_expose_source_label(client: AsyncClient, mint_token: MintTokenFn, env: Env) -> None:
    await _share(client, mint_token, env, [env.q1])
    ops = _ops(mint_token)
    pool = await client.get("/platform/school-questions", headers=ops)
    [item] = pool.json()["items"]
    assert item["sourceLabel"] == "期中卷 · 第 3 题"

    school = await client.get("/school/questions", headers=_auth(mint_token(sub=env.admin.casdoor_id)))
    [row] = school.json()["items"]
    assert row["sourceLabel"] == "期中卷 · 第 3 题"
    assert "示例" not in row["sourceLabel"]

    await _adopt(client, mint_token, env.q1)
    public = await client.get("/platform/public-questions", headers=ops)
    [prow] = public.json()["items"]
    assert prow["sourceLabel"] == "期中卷 · 第 3 题"
