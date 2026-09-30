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
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.bank.snapshots import load_variation_source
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
from jianti_adapters.db.models.bank import Question, QuestionAsset, QuestionFolder, QuestionMergeGroup
from jianti_adapters.db.models.identity import TenantMember, User
from jianti_adapters.db.models.ingestion import Document, DocumentSection
from jianti_core.types import PLATFORM_TENANT_ID
from jianti_domains.storage_keys import crop_key
from tests.api.conftest import MintTokenFn, SeededTeacher

SessionFactory = async_sessionmaker[AsyncSession]

BBOX = {"x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0}


class VisEnv(NamedTuple):
    home: UUID
    a_document: UUID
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
            a_document=doc_a.id,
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


async def test_copying_a_paper_does_not_carry_a_taken_down_public_question(
    client: AsyncClient, mint_token: MintTokenFn, vis_env: VisEnv, session_factory: SessionFactory
) -> None:
    """终审 M2（R5）：副本是新卷，已下架的公共题不能借复制带进去——422 ``paper_question_unavailable``，
    不建副本。"""
    token_c = mint_token(sub=vis_env.teacher_c)
    created = await client.post(
        "/papers", json=_paper_body([vis_env.platform_public]), headers=_auth(token_c)
    )
    assert created.status_code == 201, created.text
    paper_id = created.json()["id"]

    # 公开时照常能复制。
    assert (await client.post(f"/papers/{paper_id}/copy", headers=_auth(token_c))).status_code == 201

    await _set_visibility(session_factory, vis_env.platform_public, QuestionVisibility.PRIVATE)
    copied = await client.post(f"/papers/{paper_id}/copy", headers=_auth(token_c))
    assert copied.status_code == 422, copied.text
    assert copied.json()["code"] == "paper_question_unavailable"
    assert copied.json()["extra"]["questionIds"] == [str(vis_env.platform_public)]
    # 原卷照常能开。
    assert (await client.get(f"/papers/{paper_id}", headers=_auth(token_c))).status_code == 200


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


# ── A5b：按题 id 的读写端点 / 审核台 / 批量 / 变式来源 / 文件签名 ─────────────────────


async def test_question_detail_and_edits_treat_a_colleagues_private_question_as_missing(
    client: AsyncClient, mint_token: MintTokenFn, vis_env: VisEnv
) -> None:
    token_a = mint_token(sub=vis_env.teacher_a)
    token_b = mint_token(sub=vis_env.teacher_b)
    a_id = vis_env.a_private

    assert (await client.get(f"/questions/{a_id}", headers=_auth(token_b))).status_code == 404
    assert (await client.get(f"/questions/{a_id}", headers=_auth(token_a))).status_code == 200
    # 挂在 B 的卷里、但 created_by = A 的题：A 可读，B 不可读。
    other_id = vis_env.a_in_b_document
    assert (await client.get(f"/questions/{other_id}", headers=_auth(token_b))).status_code == 404
    assert (await client.get(f"/questions/{other_id}", headers=_auth(token_a))).status_code == 200

    patched = await client.patch(f"/questions/{a_id}", json={"stem": "B 改的"}, headers=_auth(token_b))
    assert patched.status_code == 404
    tagged = await client.put(f"/questions/{a_id}/tags", json={"names": ["x"]}, headers=_auth(token_b))
    assert tagged.status_code == 404
    assert (await client.get(f"/questions/{a_id}/assets", headers=_auth(token_b))).status_code == 404
    assert (await client.post(f"/questions/{a_id}/merge/opt-out", headers=_auth(token_b))).status_code == 404
    batch = await client.post(
        "/questions/batch-update",
        json={"updates": [{"questionId": str(a_id), "stem": "B 改的"}]},
        headers=_auth(token_b),
    )
    assert batch.status_code == 404
    # 没被改动。
    read = await client.get(f"/questions/{a_id}", headers=_auth(token_a))
    assert read.json()["stem"] == "A 的卷 第 1 题"

    ok = await client.patch(f"/questions/{a_id}", json={"stem": "A 改的"}, headers=_auth(token_a))
    assert ok.status_code == 200, ok.text


async def test_question_detail_follows_school_and_platform_visibility(
    client: AsyncClient, mint_token: MintTokenFn, vis_env: VisEnv, session_factory: SessionFactory
) -> None:
    token_b = mint_token(sub=vis_env.teacher_b)
    token_c = mint_token(sub=vis_env.teacher_c)
    await _set_visibility(session_factory, vis_env.a_private, QuestionVisibility.SCHOOL)
    assert (await client.get(f"/questions/{vis_env.a_private}", headers=_auth(token_b))).status_code == 200
    assert (await client.get(f"/questions/{vis_env.a_private}", headers=_auth(token_c))).status_code == 404

    public = await client.get(f"/questions/{vis_env.platform_public}", headers=_auth(token_c))
    assert public.status_code == 200, public.text
    assert public.json()["id"] == str(vis_env.platform_public)
    private = await client.get(f"/questions/{vis_env.platform_private}", headers=_auth(token_c))
    assert private.status_code == 404
    # 平台公共题可读但不可就地编辑。
    edited = await client.patch(
        f"/questions/{vis_env.platform_public}", json={"stem": "改"}, headers=_auth(token_c)
    )
    assert edited.status_code == 404


async def _question_rows(session_factory: SessionFactory, ids: list[UUID]) -> dict[UUID, UUID | None]:
    async with session_factory() as session:
        rows = (
            await session.execute(select(Question.id, Question.folder_id).where(Question.id.in_(ids)))
        ).all()
    return {row[0]: row[1] for row in rows}


async def test_batch_move_and_delete_treat_invisible_ids_as_missing(
    client: AsyncClient, mint_token: MintTokenFn, vis_env: VisEnv, session_factory: SessionFactory
) -> None:
    token_b = mint_token(sub=vis_env.teacher_b)
    a_id, b_id = str(vis_env.a_private), str(vis_env.b_private)
    for path, body in (
        ("/questions/batch-move", {"ids": [a_id], "folderId": None}),
        ("/questions/batch-move", {"ids": [b_id, a_id], "folderId": None}),
        ("/questions/batch-delete", {"ids": [a_id]}),
        ("/questions/batch-delete", {"ids": [b_id, a_id]}),
    ):
        response = await client.post(path, json=body, headers=_auth(token_b))
        assert response.status_code == 404, (path, body)
    # 整批 404：B 自己的那道也没被删。
    assert set(await _question_rows(session_factory, [vis_env.a_private, vis_env.b_private])) == {
        vis_env.a_private,
        vis_env.b_private,
    }


async def test_batch_move_expansion_skips_members_the_caller_cannot_see(
    client: AsyncClient,
    mint_token: MintTokenFn,
    vis_env: VisEnv,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    async with session_factory() as session:
        group = QuestionMergeGroup(
            tenant_id=vis_env.home,
            owner_id=seeded_teacher.user.id,
            fingerprint="e" * 64,
            main_question_id=vis_env.a_private,
        )
        session.add(group)
        await session.flush()
        folder = QuestionFolder(tenant_id=vis_env.home, parent_id=None, name="B 的夹")
        session.add(folder)
        await session.execute(
            update(Question)
            .where(Question.id.in_([vis_env.a_private, vis_env.b_private]))
            .values(merge_group_id=group.id)
        )
        await session.commit()
        folder_id = folder.id
    token_b = mint_token(sub=vis_env.teacher_b)
    moved = await client.post(
        "/questions/batch-move",
        json={"ids": [str(vis_env.b_private)], "folderId": str(folder_id)},
        headers=_auth(token_b),
    )
    assert moved.status_code == 200, moved.text
    assert moved.json()["moved"] == 1  # 整组展开，但 A 的私人成员不被牵连
    folders = await _question_rows(session_factory, [vis_env.a_private, vis_env.b_private])
    assert folders[vis_env.b_private] == folder_id
    assert folders[vis_env.a_private] is None


async def test_document_review_is_only_for_the_uploader(
    client: AsyncClient, mint_token: MintTokenFn, vis_env: VisEnv, seeded_school_admin: User
) -> None:
    path = f"/documents/{vis_env.a_document}/review"
    assert (await client.get(path, headers=_auth(mint_token(sub=vis_env.teacher_a)))).status_code == 200
    assert (await client.get(path, headers=_auth(mint_token(sub=vis_env.teacher_b)))).status_code == 404
    # 校管没有 QUESTION_APPROVE，审核台本来就 404（规则不变）。
    admin = mint_token(sub=seeded_school_admin.casdoor_id)
    assert (await client.get(path, headers=_auth(admin))).status_code == 404


async def test_variation_source_follows_the_visibility_predicate(
    session_factory: SessionFactory,
    vis_env: VisEnv,
    seeded_teacher: SeededTeacher,
    seeded_second_teacher: User,
) -> None:
    async def load(question_id: UUID, user_id: UUID) -> Any:
        async with session_factory() as session:
            return await load_variation_source(
                session,
                tenant_id=vis_env.home,
                question_id=question_id,
                check_visibility=True,
                user_id=user_id,
            )

    assert await load(vis_env.a_private, seeded_teacher.user.id) is not None
    assert await load(vis_env.a_private, seeded_second_teacher.id) is None
    public = await load(vis_env.platform_public, seeded_second_teacher.id)
    assert public is not None
    assert public.document.tenant_id == PLATFORM_TENANT_ID
    assert await load(vis_env.platform_private, seeded_second_teacher.id) is None
    # 不带可见性检查时仍只看租户（内部重读 / 既有调用点）。
    async with session_factory() as session:
        plain = await load_variation_source(session, tenant_id=vis_env.home, question_id=vis_env.a_private)
    assert plain is not None


async def test_variation_generation_rejects_a_colleagues_private_source(
    client: AsyncClient, mint_token: MintTokenFn, vis_env: VisEnv
) -> None:
    body = {
        "questionId": str(vis_env.a_private),
        "count": 2,
        "difficulty": "similar",
        "focus": "",
        "instructions": "",
        "qualityMode": "reviewed",
        "diagramMode": "auto",
        "idempotencyKey": "vis-" + "a" * 20,
    }
    response = await client.post("/variations", json=body, headers=_auth(mint_token(sub=vis_env.teacher_b)))
    assert response.status_code == 404, response.text


async def test_file_urls_for_a_colleagues_private_question_and_document_are_404(
    client: AsyncClient, mint_token: MintTokenFn, vis_env: VisEnv, session_factory: SessionFactory
) -> None:
    token_a = mint_token(sub=vis_env.teacher_a)
    token_b = mint_token(sub=vis_env.teacher_b)
    key = vis_env.a_private_key
    assert (await client.get("/files/url", params={"key": key}, headers=_auth(token_a))).status_code == 200
    assert (await client.get("/files/url", params={"key": key}, headers=_auth(token_b))).status_code == 404
    # 同一份文档里的其它对象（原卷 / 页图）：上传者之外的老师一律 404。
    original = f"documents/{vis_env.a_document}/original/source.pdf"
    assert (
        await client.get("/files/url", params={"key": original}, headers=_auth(token_a))
    ).status_code == 200
    assert (
        await client.get("/files/url", params={"key": original}, headers=_auth(token_b))
    ).status_code == 404

    # 改成 school 后题图对 B 可读，原卷仍不行。
    await _set_visibility(session_factory, vis_env.a_private, QuestionVisibility.SCHOOL)
    assert (await client.get("/files/url", params={"key": key}, headers=_auth(token_b))).status_code == 200
    assert (
        await client.get("/files/url", params={"key": original}, headers=_auth(token_b))
    ).status_code == 404
