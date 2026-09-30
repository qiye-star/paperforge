"""题目可见性收紧（docs/plan/14 A5，决策 E5，裁定 R5）的 API 回归。

谓词：可见 = 自己创建（``COALESCE(questions.created_by, documents.created_by)``，限本租户）∪ 本校 ``school`` ∪
平台 ``public``。本文件验：

- 同校两位老师：A 的私人题 B 在题库总览 / 统计 / ``listApprovedQuestions`` / ``listQuestions`` 里都看不到、
  组卷加不进去；改成 ``school``（直接写库——共享端点是 C3）之后都能；
- 有效创建者：``questions.created_by`` 优先，为空落到文档上传者；
- 平台公共题：别的学校搜得到、能组卷、题图能读（公开桶）；平台私人题搜不到、加不进、题图 404；
  别校私人题图 404；
- R5：已进卷的公共题下架（改回 private）后，旧卷照常打开 / 保存 / 打印、题图照常能读，新卷不能再选；
- 校管没有 ``QUESTION_SEARCH_OWN``，题库端点仍然 404（校管端点是 C3）。
"""

from __future__ import annotations

from typing import Any, NamedTuple
from uuid import UUID, uuid4

import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import (
    AssetKind,
    AssetRole,
    DocumentStatus,
    MembershipRole,
    MembershipStatus,
    QuestionStatus,
    QuestionType,
    QuestionVisibility,
    UserPool,
    UserStatus,
)
from jianti_adapters.db.models.bank import Question, QuestionAsset, QuestionMergeGroup
from jianti_adapters.db.models.identity import TenantMember, User
from jianti_adapters.db.models.ingestion import Document, DocumentSection
from jianti_core.types import PLATFORM_TENANT_ID
from jianti_domains.storage_keys import crop_key
from tests.api.conftest import MintTokenFn, SeededTeacher

SessionFactory = async_sessionmaker[AsyncSession]

BBOX = {"x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0}


class VisEnv(NamedTuple):
    home: UUID
    teacher_a: str
    teacher_b: str
    teacher_c: str  # 别的学校（seeded_teacher.other_tenant）
    #: A 上传的卷里的题，``questions.created_by`` 为空——有效创建者落到文档上传者 A。
    a_private: UUID
    a_private_key: str
    #: B 上传的卷里、但 ``questions.created_by = A`` 的题——有效创建者是 A（题目自己的列优先）。
    a_in_b_document: UUID
    #: B 上传的卷里的题（有效创建者 B）。
    b_private: UUID
    platform_public: UUID
    platform_public_key: str
    platform_private: UUID
    platform_private_key: str


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def _document(
    session: AsyncSession, *, tenant_id: UUID, name: str, created_by: UUID | None
) -> tuple[Document, DocumentSection]:
    document = Document(
        tenant_id=tenant_id,
        name=name,
        mime_type="application/pdf",
        page_count=1,
        status=DocumentStatus.COMPLETE,
        subject="数学",
        grade="初二",
        created_by=created_by,
    )
    session.add(document)
    await session.flush()
    section = DocumentSection(tenant_id=tenant_id, document_id=document.id, ordinal=1, label="第一节")
    session.add(section)
    await session.flush()
    return document, section


async def _question(
    session: AsyncSession,
    document: Document,
    section: DocumentSection,
    number: str,
    *,
    visibility: QuestionVisibility = QuestionVisibility.PRIVATE,
    created_by: UUID | None = None,
) -> Question:
    question = Question(
        tenant_id=document.tenant_id,
        document_id=document.id,
        section_id=section.id,
        number=number,
        type=QuestionType.SINGLE,
        stem=f"{document.name} 第 {number} 题",
        options=[{"key": "A", "content": "1"}, {"key": "B", "content": "2"}],
        answer="A",
        page_number=1,
        bbox=BBOX,
        status=QuestionStatus.APPROVED,
        visibility=visibility,
        created_by=created_by,
    )
    session.add(question)
    await session.flush()
    return question


async def _asset(session: AsyncSession, question: Question) -> str:
    asset_id = uuid4()
    key = crop_key(question.document_id, question.id, asset_id)
    session.add(
        QuestionAsset(
            id=asset_id,
            tenant_id=question.tenant_id,
            question_id=question.id,
            kind=AssetKind.FIGURE,
            role=AssetRole.QUESTION,
            label="题图",
            crop_key=key,
            bbox=BBOX,
        )
    )
    await session.flush()
    return key


@pytest_asyncio.fixture(loop_scope="session")
async def vis_env(
    session_factory: SessionFactory, seeded_teacher: SeededTeacher, seeded_second_teacher: User
) -> VisEnv:
    home = seeded_teacher.home_tenant.id
    teacher_a = seeded_teacher.user.id
    teacher_b = seeded_second_teacher.id
    async with session_factory() as session:
        teacher_c = User(
            casdoor_id="u-teacher-other-school",
            email="c@example.com",
            display_name="别校教师",
            pool=UserPool.BIZ,
            status=UserStatus.ACTIVE,
        )
        session.add(teacher_c)
        await session.flush()
        session.add(
            TenantMember(
                tenant_id=seeded_teacher.other_tenant.id,
                user_id=teacher_c.id,
                role=MembershipRole.TEACHER,
                status=MembershipStatus.ACTIVE,
            )
        )

        doc_a, sec_a = await _document(session, tenant_id=home, name="A 的卷", created_by=teacher_a)
        a_private = await _question(session, doc_a, sec_a, "1")
        a_private_key = await _asset(session, a_private)

        doc_b, sec_b = await _document(session, tenant_id=home, name="B 的卷", created_by=teacher_b)
        b_private = await _question(session, doc_b, sec_b, "1")
        a_in_b_document = await _question(session, doc_b, sec_b, "2", created_by=teacher_a)

        doc_p, sec_p = await _document(session, tenant_id=PLATFORM_TENANT_ID, name="公共卷", created_by=None)
        platform_public = await _question(session, doc_p, sec_p, "1", visibility=QuestionVisibility.PUBLIC)
        platform_public_key = await _asset(session, platform_public)
        platform_private = await _question(session, doc_p, sec_p, "2")
        platform_private_key = await _asset(session, platform_private)
        await session.commit()
        return VisEnv(
            home=home,
            teacher_a=seeded_teacher.user.casdoor_id,
            teacher_b=seeded_second_teacher.casdoor_id,
            teacher_c=teacher_c.casdoor_id,
            a_private=a_private.id,
            a_private_key=a_private_key,
            a_in_b_document=a_in_b_document.id,
            b_private=b_private.id,
            platform_public=platform_public.id,
            platform_public_key=platform_public_key,
            platform_private=platform_private.id,
            platform_private_key=platform_private_key,
        )


def _paper_body(question_ids: list[UUID]) -> dict[str, Any]:
    return {
        "title": "可见性测试卷",
        "subtitle": "",
        "settings": {
            "version": 1,
            "presetKey": "zhongkao_math",
            "subject": "数学",
            "stage": "middle",
            "columns": 1,
            "showCandidateInfo": True,
            "notice": "",
            "sections": [
                {
                    "id": "choice",
                    "title": "选择题",
                    "acceptedTypes": ["single", "multiple"],
                    "defaultScore": 4,
                    "scoreSequence": [],
                }
            ],
        },
        "items": [
            {"questionId": str(question_id), "sectionId": "choice", "score": 4}
            for question_id in question_ids
        ],
    }


async def _overview_ids(client: AsyncClient, token: str) -> tuple[set[str], dict[str, int]]:
    response = await client.get("/bank/overview", headers=_auth(token))
    assert response.status_code == 200, response.text
    body = response.json()
    return {item["id"] for item in body["items"]}, body["stats"]


async def _approved_ids(client: AsyncClient, token: str, ids: list[UUID] | None = None) -> list[str]:
    params: list[tuple[str, str | int | float | bool | None]] = [
        ("ids", str(question_id)) for question_id in ids or ()
    ]
    response = await client.get("/questions/approved", params=params, headers=_auth(token))
    assert response.status_code == 200, response.text
    return [item["id"] for item in response.json()]


async def _set_visibility(
    session_factory: SessionFactory, question_id: UUID, visibility: QuestionVisibility
) -> None:
    async with session_factory() as session:
        await session.execute(
            update(Question).where(Question.id == question_id).values(visibility=visibility)
        )
        await session.commit()


# ── 同校两位老师 ────────────────────────────────────────────────────────────────


async def test_teacher_b_cannot_see_teacher_a_private_question_anywhere(
    client: AsyncClient, mint_token: MintTokenFn, vis_env: VisEnv
) -> None:
    token_b = mint_token(sub=vis_env.teacher_b)
    a_id = str(vis_env.a_private)

    ids, stats = await _overview_ids(client, token_b)
    assert a_id not in ids
    assert str(vis_env.b_private) in ids
    # B 可见：自己的 1 道 + 平台公共 1 道；A 的两道（含挂在 B 卷里、created_by = A 的那道）都不算。
    assert stats["total"] == 2
    assert stats["approved"] == 2

    assert a_id not in await _approved_ids(client, token_b)
    assert await _approved_ids(client, token_b, [vis_env.a_private]) == []

    listed = await client.get("/questions", headers=_auth(token_b))
    assert listed.status_code == 200
    assert a_id not in {item["id"] for item in listed.json()["items"]}

    created = await client.post("/papers", json=_paper_body([vis_env.a_private]), headers=_auth(token_b))
    assert created.status_code == 422
    assert created.json()["code"] == "paper_question_unavailable"
    assert created.json()["extra"]["questionIds"] == [a_id]

    # 搜题干也搜不到。
    searched = await client.get("/bank/overview", params={"q": "A 的卷"}, headers=_auth(token_b))
    assert searched.json()["items"] == []


async def test_teacher_a_sees_own_questions_via_both_creator_columns(
    client: AsyncClient, mint_token: MintTokenFn, vis_env: VisEnv
) -> None:
    token_a = mint_token(sub=vis_env.teacher_a)
    ids, _stats = await _overview_ids(client, token_a)
    # created_by 为空 → 落到文档上传者 A；B 的卷里 created_by = A → A 的（题目自己的列优先）。
    assert {str(vis_env.a_private), str(vis_env.a_in_b_document)} <= ids
    assert str(vis_env.b_private) not in ids

    approved = await client.get(
        "/questions/approved", params=[("ids", str(vis_env.a_private))], headers=_auth(token_a)
    )
    [card] = approved.json()
    assert card["assets"][0]["imageUrl"] is not None
    assert "/documents?" in card["assets"][0]["imageUrl"]


async def test_school_visibility_makes_it_visible_to_the_whole_school(
    client: AsyncClient, mint_token: MintTokenFn, vis_env: VisEnv, session_factory: SessionFactory
) -> None:
    await _set_visibility(session_factory, vis_env.a_private, QuestionVisibility.SCHOOL)
    token_b = mint_token(sub=vis_env.teacher_b)

    ids, stats = await _overview_ids(client, token_b)
    assert str(vis_env.a_private) in ids
    assert stats["total"] == 3
    approved = await client.get(
        "/questions/approved", params=[("ids", str(vis_env.a_private))], headers=_auth(token_b)
    )
    [card] = approved.json()
    assert card["id"] == str(vis_env.a_private)
    assert card["assets"][0]["imageUrl"] is not None

    created = await client.post("/papers", json=_paper_body([vis_env.a_private]), headers=_auth(token_b))
    assert created.status_code == 201, created.text
    assert created.json()["items"][0]["inBank"] is True

    # 别的学校仍然看不到本校 school 题。
    token_c = mint_token(sub=vis_env.teacher_c)
    other_ids, _ = await _overview_ids(client, token_c)
    assert str(vis_env.a_private) not in other_ids


# ── 平台公共题库 ────────────────────────────────────────────────────────────────


async def test_platform_public_question_is_visible_to_other_schools_and_images_are_readable(
    client: AsyncClient, mint_token: MintTokenFn, vis_env: VisEnv
) -> None:
    token_c = mint_token(sub=vis_env.teacher_c)
    ids, stats = await _overview_ids(client, token_c)
    assert ids == {str(vis_env.platform_public)}
    assert stats["total"] == 1

    [card] = (
        await client.get(
            "/questions/approved", params=[("ids", str(vis_env.platform_public))], headers=_auth(token_c)
        )
    ).json()
    # 平台租户的对象在公开桶。
    assert "/public?" in card["assets"][0]["imageUrl"]
    assert card["document"]["documentName"] == "公共卷"

    url = await client.get("/files/url", params={"key": vis_env.platform_public_key}, headers=_auth(token_c))
    assert url.status_code == 200, url.text
    assert "/public?" in url.json()["url"]

    created = await client.post(
        "/papers", json=_paper_body([vis_env.platform_public]), headers=_auth(token_c)
    )
    assert created.status_code == 201, created.text
    assert created.json()["items"][0]["question"]["id"] == str(vis_env.platform_public)


async def test_platform_private_and_other_school_private_are_invisible(
    client: AsyncClient, mint_token: MintTokenFn, vis_env: VisEnv
) -> None:
    token_c = mint_token(sub=vis_env.teacher_c)
    assert await _approved_ids(client, token_c, [vis_env.platform_private, vis_env.a_private]) == []

    created = await client.post(
        "/papers", json=_paper_body([vis_env.platform_private]), headers=_auth(token_c)
    )
    assert created.status_code == 422
    assert created.json()["code"] == "paper_question_unavailable"

    for key in (vis_env.platform_private_key, vis_env.a_private_key):
        response = await client.get("/files/url", params={"key": key}, headers=_auth(token_c))
        assert response.status_code == 404, key
    # 平台原卷 / 页图从不挂在题上：别的学校一律 404。
    platform_document_id = vis_env.platform_public_key.split("/")[1]
    original = await client.get(
        "/files/url",
        params={"key": f"documents/{platform_document_id}/original/source.pdf"},
        headers=_auth(token_c),
    )
    assert original.status_code == 404


async def test_taken_down_public_question_stays_readable_in_existing_papers(
    client: AsyncClient, mint_token: MintTokenFn, vis_env: VisEnv, session_factory: SessionFactory
) -> None:
    """R5：下架 = 平台租户内改回 private。已进卷的照常能开 / 能存 / 能打印、题图能读；新卷不能再选。"""
    token_c = mint_token(sub=vis_env.teacher_c)
    created = await client.post(
        "/papers", json=_paper_body([vis_env.platform_public]), headers=_auth(token_c)
    )
    assert created.status_code == 201, created.text
    paper_id = created.json()["id"]

    await _set_visibility(session_factory, vis_env.platform_public, QuestionVisibility.PRIVATE)

    opened = await client.get(f"/papers/{paper_id}", headers=_auth(token_c))
    assert opened.status_code == 200
    [item] = opened.json()["items"]
    assert item["question"]["id"] == str(vis_env.platform_public)
    assert item["inBank"] is False
    assert "/public?" in item["question"]["assets"][0]["imageUrl"]

    saved = await client.put(
        f"/papers/{paper_id}", json=_paper_body([vis_env.platform_public]), headers=_auth(token_c)
    )
    assert saved.status_code == 200, saved.text

    printed = await client.get(f"/papers/{paper_id}/print-data", headers=_auth(token_c))
    assert printed.status_code == 200
    [print_item] = printed.json()["items"]
    assert "/public?" in print_item["assets"][0]["url"]

    url = await client.get("/files/url", params={"key": vis_env.platform_public_key}, headers=_auth(token_c))
    assert url.status_code == 200

    fresh = await client.post("/papers", json=_paper_body([vis_env.platform_public]), headers=_auth(token_c))
    assert fresh.status_code == 422
    assert fresh.json()["code"] == "paper_question_unavailable"
    assert str(vis_env.platform_public) not in (await _overview_ids(client, token_c))[0]


async def test_school_admin_still_has_no_question_search(
    client: AsyncClient, mint_token: MintTokenFn, vis_env: VisEnv, seeded_school_admin: User
) -> None:
    token = mint_token(sub=seeded_school_admin.casdoor_id)
    assert (await client.get("/bank/overview", headers=_auth(token))).status_code == 404
    assert (await client.get("/questions/approved", headers=_auth(token))).status_code == 404


# ── 合并组（10f）× 可见性 ───────────────────────────────────────────────────────


async def test_merge_group_card_falls_back_to_a_member_the_caller_can_see(
    client: AsyncClient,
    mint_token: MintTokenFn,
    vis_env: VisEnv,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    """同一道题 A、B 各导入一份进了同一个组、A 的是主版本：B 不该连自己导入的那份都看不到。

    主版本对调用方不可见时，卡片换成组内调用方可见的成员（id 最小的）；主版本可见时仍是主版本（10f 原样）。
    """
    async with session_factory() as session:
        group = QuestionMergeGroup(
            tenant_id=vis_env.home,
            owner_id=seeded_teacher.user.id,
            fingerprint="f" * 64,
            main_question_id=vis_env.a_private,
        )
        session.add(group)
        await session.flush()
        await session.execute(
            update(Question)
            .where(Question.id.in_([vis_env.a_private, vis_env.b_private]))
            .values(merge_group_id=group.id)
        )
        await session.commit()

    token_a = mint_token(sub=vis_env.teacher_a)
    token_b = mint_token(sub=vis_env.teacher_b)
    ids_a, _ = await _overview_ids(client, token_a)
    assert str(vis_env.a_private) in ids_a and str(vis_env.b_private) not in ids_a
    ids_b, _ = await _overview_ids(client, token_b)
    assert str(vis_env.b_private) in ids_b and str(vis_env.a_private) not in ids_b
    # 按组内任一 id 取卡片：都换成调用方自己的那张。
    assert await _approved_ids(client, token_b, [vis_env.a_private]) == [str(vis_env.b_private)]
    created = await client.post("/papers", json=_paper_body([vis_env.b_private]), headers=_auth(token_b))
    assert created.status_code == 201, created.text

    # 主版本变成 school：B 看到的卡片回到主版本，自己那份不再单独出现。
    await _set_visibility(session_factory, vis_env.a_private, QuestionVisibility.SCHOOL)
    ids_b, _ = await _overview_ids(client, token_b)
    assert str(vis_env.a_private) in ids_b and str(vis_env.b_private) not in ids_b
