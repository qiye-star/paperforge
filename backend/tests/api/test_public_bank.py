"""平台公共题库（docs/plan/14 D1，决策 E2，裁定 R5/R7）的 API 回归。

- 采纳：字段 / 题图（对象复制进公开桶）/ 标签 / 共用材料复制进平台租户，源题不动，幂等；
- 其他租户 ``scope=public`` 搜得到；两所学校各自组卷，``paper_items.question_id`` 都是**同一道**
  公共题（引用而非复制）；
- 打印题图走公开桶签名；运营修正内容后引用它的卷打印出新内容；
- 下架：新卷不能再选、旧卷照常打开 / 打印；重新上架恢复；
- 业务池令牌访问 /platform/* 一律 404；租户不能编辑 / 删除公共题；
- 跨租户的私人 / 校本题始终不可见；运营列表带引用数与来源学校。
"""

from __future__ import annotations

from typing import Any, NamedTuple
from uuid import UUID, uuid4

import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import (
    AssetKind,
    AssetRole,
    DocumentStatus,
    MaterialOrigin,
    MembershipRole,
    MembershipStatus,
    QuestionStatus,
    QuestionType,
    QuestionVisibility,
    UserPool,
    UserStatus,
)
from jianti_adapters.db.models.bank import (
    MaterialAsset,
    Question,
    QuestionAsset,
    QuestionMaterial,
    QuestionTag,
    Tag,
)
from jianti_adapters.db.models.identity import AuditLog, TenantMember, User
from jianti_adapters.db.models.ingestion import Document, DocumentSection
from jianti_adapters.db.models.papers import PaperItem
from jianti_adapters.db.models.teaching import AssignmentItem
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_core.types import PLATFORM_TENANT_ID
from jianti_domains.bank.public_bank import PUBLIC_BANK_DOCUMENT_MIME
from jianti_domains.storage_keys import Bucket, crop_key
from tests.api.conftest import OPS_AUD, OPS_ORG, MintTokenFn, SeededTeacher

SessionFactory = async_sessionmaker[AsyncSession]

BBOX = {"x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0}
IMAGE_BYTES = b"\xff\xd8\xff\xe0fake-jpeg-bytes"


class Env(NamedTuple):
    home: UUID
    other: UUID
    teacher_a: str  # home 校，源题作者
    teacher_c: str  # other 校
    source_document: UUID
    school_q: UUID
    school_q_key: str
    mat_q1: UUID
    mat_q2: UUID
    private_q: UUID
    pending_q: UUID
    broken_q: UUID
    broken_present_key: str


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def _ops(mint_token: MintTokenFn) -> dict[str, str]:
    return _auth(mint_token(sub="u-ops-public-bank", organization=OPS_ORG, audience=OPS_AUD))


async def _put(storage: InMemoryStorage, key: str) -> None:
    await storage.put_bytes(key, IMAGE_BYTES, bucket=Bucket.DOCUMENTS, content_type="image/jpeg")


def _question(
    document: Document,
    section: DocumentSection,
    number: str,
    *,
    visibility: QuestionVisibility = QuestionVisibility.SCHOOL,
    status: QuestionStatus = QuestionStatus.APPROVED,
    material_id: UUID | None = None,
    material_order: int | None = None,
) -> Question:
    return Question(
        id=uuid4(),
        tenant_id=document.tenant_id,
        document_id=document.id,
        section_id=section.id,
        number=number,
        type=QuestionType.SINGLE,
        stem=f"源卷第 {number} 题：1 + 1 = ?",
        options=[{"key": "A", "content": "1"}, {"key": "B", "content": "2"}],
        answer="B",
        analysis=f"第 {number} 题解析",
        page_number=1,
        bbox=BBOX,
        status=status,
        needs_human_review=status is not QuestionStatus.APPROVED,
        score=4,
        visibility=visibility,
        material_id=material_id,
        material_order=material_order,
    )


def _asset(question: Question, key: str, asset_id: UUID, position: int = 0) -> QuestionAsset:
    return QuestionAsset(
        id=asset_id,
        tenant_id=question.tenant_id,
        question_id=question.id,
        kind=AssetKind.FIGURE,
        role=AssetRole.QUESTION,
        label="题图",
        crop_key=key,
        source_key=f"documents/{question.document_id}/pages/0001-{'a' * 64}.png",
        bbox=BBOX,
        position=position,
    )


@pytest_asyncio.fixture(loop_scope="session")
async def env(
    session_factory: SessionFactory, seeded_teacher: SeededTeacher, memory_storage: InMemoryStorage
) -> Env:
    home = seeded_teacher.home_tenant.id
    other = seeded_teacher.other_tenant.id
    async with session_factory() as session:
        teacher_c = User(
            casdoor_id="u-teacher-c-public",
            email="c-public@example.com",
            display_name="别校教师",
            pool=UserPool.BIZ,
            status=UserStatus.ACTIVE,
        )
        session.add(teacher_c)
        await session.flush()
        session.add(
            TenantMember(
                tenant_id=other,
                user_id=teacher_c.id,
                role=MembershipRole.TEACHER,
                status=MembershipStatus.ACTIVE,
            )
        )
        document = Document(
            tenant_id=home,
            name="示例一中 2024 期中卷",
            mime_type="application/pdf",
            page_count=1,
            status=DocumentStatus.COMPLETE,
            subject="数学",
            grade="初二",
            source_year=2024,
            source_school="示例一中",
            created_by=seeded_teacher.user.id,
        )
        session.add(document)
        await session.flush()
        section = DocumentSection(
            tenant_id=home, document_id=document.id, ordinal=1, label="选择题", subject="数学"
        )
        session.add(section)
        await session.flush()

        school_q = _question(document, section, "1")
        private_q = _question(document, section, "2", visibility=QuestionVisibility.PRIVATE)
        pending_q = _question(document, section, "3", status=QuestionStatus.PENDING)
        broken_q = _question(document, section, "4")
        material = QuestionMaterial(
            id=uuid4(),
            tenant_id=home,
            document_id=document.id,
            section_id=section.id,
            ordinal=0,
            content="阅读下面的材料",
            page_number=1,
            regions=[],
            origin=MaterialOrigin.MANUAL,
        )
        session.add(material)
        await session.flush()
        mat_q1 = _question(document, section, "5", material_id=material.id, material_order=0)
        mat_q2 = _question(document, section, "6", material_id=material.id, material_order=1)
        session.add_all([school_q, private_q, pending_q, broken_q, mat_q1, mat_q2])
        await session.flush()

        school_asset_id = uuid4()
        school_q_key = crop_key(document.id, school_q.id, school_asset_id)
        session.add(_asset(school_q, school_q_key, school_asset_id))
        await _put(memory_storage, school_q_key)

        present_id, missing_id = uuid4(), uuid4()
        broken_present_key = crop_key(document.id, broken_q.id, present_id)
        session.add(_asset(broken_q, broken_present_key, present_id, 0))
        session.add(_asset(broken_q, crop_key(document.id, broken_q.id, missing_id), missing_id, 1))
        await _put(memory_storage, broken_present_key)

        material_asset_id = uuid4()
        material_key = crop_key(document.id, material.id, material_asset_id)
        session.add(
            MaterialAsset(
                id=material_asset_id,
                tenant_id=home,
                material_id=material.id,
                page_number=1,
                bbox=BBOX,
                storage_key=material_key,
            )
        )
        await _put(memory_storage, material_key)

        for name in ("函数", "代数"):
            tag = Tag(tenant_id=home, name=name)
            session.add(tag)
            await session.flush()
            session.add(QuestionTag(tenant_id=home, question_id=school_q.id, tag_id=tag.id))
        await session.commit()
        return Env(
            home=home,
            other=other,
            teacher_a=seeded_teacher.user.casdoor_id,
            teacher_c=teacher_c.casdoor_id,
            source_document=document.id,
            school_q=school_q.id,
            school_q_key=school_q_key,
            mat_q1=mat_q1.id,
            mat_q2=mat_q2.id,
            private_q=private_q.id,
            pending_q=pending_q.id,
            broken_q=broken_q.id,
            broken_present_key=broken_present_key,
        )


async def _adopt(client: AsyncClient, mint_token: MintTokenFn, ids: list[UUID]) -> dict[str, Any]:
    response = await client.post(
        "/platform/public-questions/adopt",
        json={"questionIds": [str(question_id) for question_id in ids]},
        headers=_ops(mint_token),
    )
    assert response.status_code == 200, response.text
    body: dict[str, Any] = response.json()
    return body


async def _adopt_one(client: AsyncClient, mint_token: MintTokenFn, source: UUID) -> UUID:
    body = await _adopt(client, mint_token, [source])
    [result] = body["results"]
    assert result["status"] in ("adopted", "already_adopted"), result
    return UUID(result["publicQuestionId"])


def _paper_body(question_ids: list[UUID]) -> dict[str, Any]:
    return {
        "title": "公共题测试卷",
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


async def _overview_ids(client: AsyncClient, token: str, scope: str | None = None) -> set[str]:
    params = {"scope": scope} if scope else {}
    response = await client.get("/bank/overview", params=params, headers=_auth(token))
    assert response.status_code == 200, response.text
    return {item["id"] for item in response.json()["items"]}


# ── 采纳 ──────────────────────────────────────────────────────────────────────


async def test_adopt_copies_fields_assets_and_tags_into_platform_tenant(
    client: AsyncClient,
    mint_token: MintTokenFn,
    env: Env,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
) -> None:
    body = await _adopt(client, mint_token, [env.school_q])
    assert (body["adopted"], body["alreadyAdopted"], body["failed"]) == (1, 0, 0)
    public_id = UUID(body["results"][0]["publicQuestionId"])
    assert public_id != env.school_q

    async with session_factory() as session:
        copy = await session.get(Question, public_id)
        source = await session.get(Question, env.school_q)
        assert copy is not None and source is not None
        assert copy.tenant_id == PLATFORM_TENANT_ID
        assert copy.visibility is QuestionVisibility.PUBLIC
        assert copy.status is QuestionStatus.APPROVED
        assert copy.adopted_from_id == env.school_q
        assert copy.created_by is None
        for field in ("stem", "options", "answer", "analysis", "type", "answer_status", "number"):
            assert getattr(copy, field) == getattr(source, field), field
        assert float(copy.score) == float(source.score)
        # 源题不动。
        assert source.tenant_id == env.home
        assert source.visibility is QuestionVisibility.SCHOOL
        assert source.adopted_from_id is None

        document = await session.get(Document, copy.document_id)
        assert document is not None
        assert document.tenant_id == PLATFORM_TENANT_ID
        assert document.mime_type == PUBLIC_BANK_DOCUMENT_MIME
        assert document.status is DocumentStatus.COMPLETE
        # 不泄露来源学校：名字不含源文档名 / 校名，``source_school`` 置空。
        assert "示例一中" not in document.name
        assert document.source_school is None
        assert (document.subject, document.grade, document.source_year) == ("数学", "初二", 2024)

        [asset] = (
            (await session.execute(select(QuestionAsset).where(QuestionAsset.question_id == public_id)))
            .scalars()
            .all()
        )
        assert asset.tenant_id == PLATFORM_TENANT_ID
        assert asset.crop_key is not None
        assert asset.crop_key.startswith(f"documents/{copy.document_id}/crops/{public_id}/")
        assert asset.source_key is None  # 整页图不复制
        tag_names = set(
            (
                await session.execute(
                    select(Tag.name)
                    .join(QuestionTag, QuestionTag.tag_id == Tag.id)
                    .where(QuestionTag.question_id == public_id, Tag.tenant_id == PLATFORM_TENANT_ID)
                )
            ).scalars()
        )
        assert tag_names == {"函数", "代数"}
        audits = (
            (await session.execute(select(AuditLog).where(AuditLog.action == "public_question.adopt")))
            .scalars()
            .all()
        )
        assert [(row.tenant_id, row.target_id) for row in audits] == [(PLATFORM_TENANT_ID, str(public_id))]

    copied = await memory_storage.get_bytes(asset.crop_key, bucket=Bucket.PUBLIC, max_bytes=1024)
    assert copied == IMAGE_BYTES
    # 源对象仍在私有桶。
    assert await memory_storage.stat(env.school_q_key, bucket=Bucket.DOCUMENTS) is not None

    detail = await client.get(f"/platform/public-questions/{public_id}", headers=_ops(mint_token))
    assert detail.status_code == 200, detail.text
    detail_body = detail.json()
    assert detail_body["publicStatus"] == "public"
    assert detail_body["adoptedFromTenantName"] == "示例一中"
    assert "/public?" in detail_body["assets"][0]["imageUrl"]
    assert {tag["name"] for tag in detail_body["tags"]} == {"函数", "代数"}


async def test_adopt_is_idempotent(
    client: AsyncClient, mint_token: MintTokenFn, env: Env, session_factory: SessionFactory
) -> None:
    first = await _adopt_one(client, mint_token, env.school_q)
    body = await _adopt(client, mint_token, [env.school_q, env.school_q])
    assert body["results"] == [
        {
            "sourceQuestionId": str(env.school_q),
            "status": "already_adopted",
            "publicQuestionId": str(first),
            "errorCode": None,
            "errorMessage": None,
        }
    ]
    async with session_factory() as session:
        count = (
            await session.execute(
                select(func.count()).select_from(Question).where(Question.adopted_from_id == env.school_q)
            )
        ).scalar_one()
        audits = (
            await session.execute(
                select(func.count()).select_from(AuditLog).where(AuditLog.action == "public_question.adopt")
            )
        ).scalar_one()
    assert count == 1
    assert audits == 1


async def test_adopt_rejects_private_pending_missing_and_platform_questions(
    client: AsyncClient,
    mint_token: MintTokenFn,
    env: Env,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
) -> None:
    public_id = await _adopt_one(client, mint_token, env.school_q)
    body = await _adopt(
        client, mint_token, [env.private_q, env.pending_q, uuid4(), public_id, env.broken_q, env.mat_q1]
    )
    codes = [(item["status"], item["errorCode"]) for item in body["results"]]
    assert codes == [
        ("failed", "not_found"),
        ("failed", "question_not_in_bank"),
        ("failed", "not_found"),
        ("failed", "not_found"),  # 平台题本身不能再被采纳
        ("failed", "adopt_asset_missing"),
        ("adopted", None),  # 一道失败不影响其它
    ]
    assert (body["adopted"], body["failed"]) == (1, 5)
    async with session_factory() as session:
        broken = (
            await session.execute(
                select(func.count()).select_from(Question).where(Question.adopted_from_id == env.broken_q)
            )
        ).scalar_one()
    assert broken == 0
    # 缺图那道：先复制成功的那张已被清掉——公开桶里只有 school_q 的题图与 mat_q1 所在材料的图。
    public_keys = [stat.key async for stat in memory_storage.list_objects(bucket=Bucket.PUBLIC)]
    assert len(public_keys) == 2
    assert all(f"/{env.broken_q}/" not in key for key in public_keys)


async def test_adopt_copies_shared_material_once(
    client: AsyncClient, mint_token: MintTokenFn, env: Env, session_factory: SessionFactory
) -> None:
    first = await _adopt_one(client, mint_token, env.mat_q1)
    second = await _adopt_one(client, mint_token, env.mat_q2)
    async with session_factory() as session:
        copies = {
            row.id: row
            for row in (
                await session.execute(select(Question).where(Question.id.in_([first, second])))
            ).scalars()
        }
        material_ids = {row.material_id for row in copies.values()}
        assert len(material_ids) == 1
        [material_id] = material_ids
        assert material_id is not None
        material = await session.get(QuestionMaterial, material_id)
        assert material is not None
        assert material.tenant_id == PLATFORM_TENANT_ID
        assert material.document_id == copies[first].document_id == copies[second].document_id
        assert material.content == "阅读下面的材料"
        [material_asset] = (
            (await session.execute(select(MaterialAsset).where(MaterialAsset.material_id == material_id)))
            .scalars()
            .all()
        )
        assert material_asset.storage_key.startswith(f"documents/{material.document_id}/crops/{material_id}/")
        assert [copies[first].material_order, copies[second].material_order] == [0, 1]
        platform_materials = (
            await session.execute(
                select(func.count())
                .select_from(QuestionMaterial)
                .where(QuestionMaterial.tenant_id == PLATFORM_TENANT_ID)
            )
        ).scalar_one()
    assert platform_materials == 1

    # 别校老师组卷选到它，材料与材料图照常出（公开桶）。
    token_c = mint_token(sub=env.teacher_c)
    [card] = (
        await client.get("/questions/approved", params=[("ids", str(first))], headers=_auth(token_c))
    ).json()
    assert card["material"]["content"] == "阅读下面的材料"
    assert "/public?" in card["material"]["assets"][0]["imageUrl"]


# ── 租户侧读取与引用 ──────────────────────────────────────────────────────────


async def test_scope_param_filters_bank_search(
    client: AsyncClient, mint_token: MintTokenFn, env: Env
) -> None:
    token_c = mint_token(sub=env.teacher_c)
    token_a = mint_token(sub=env.teacher_a)
    assert await _overview_ids(client, token_c, "public") == set()
    public_id = await _adopt_one(client, mint_token, env.school_q)

    assert await _overview_ids(client, token_c, "public") == {str(public_id)}
    assert await _overview_ids(client, token_c) == {str(public_id)}
    assert await _overview_ids(client, token_c, "all") == {str(public_id)}
    assert await _overview_ids(client, token_c, "mine") == set()
    assert await _overview_ids(client, token_c, "school") == set()

    a_school = await _overview_ids(client, token_a, "school")
    assert str(env.school_q) in a_school and str(public_id) not in a_school
    assert str(env.private_q) in await _overview_ids(client, token_a, "mine")
    assert await _overview_ids(client, token_a, "public") == {str(public_id)}
    a_all = await _overview_ids(client, token_a)
    assert {str(env.school_q), str(env.private_q), str(public_id)} <= a_all

    bad = await client.get("/bank/overview", params={"scope": "everything"}, headers=_auth(token_c))
    assert bad.status_code == 422
    assert bad.json()["code"] == "validation_failed"


async def test_two_schools_reference_the_same_public_question(
    client: AsyncClient, mint_token: MintTokenFn, env: Env, session_factory: SessionFactory
) -> None:
    """引用而非复制：两所学校各自组卷，``paper_items.question_id`` 都是同一道公共题。"""
    public_id = await _adopt_one(client, mint_token, env.school_q)
    token_c = mint_token(sub=env.teacher_c)
    token_a = mint_token(sub=env.teacher_a)

    paper_ids: list[UUID] = []
    for token in (token_c, token_a):
        created = await client.post("/papers", json=_paper_body([public_id]), headers=_auth(token))
        assert created.status_code == 201, created.text
        [item] = created.json()["items"]
        assert item["question"]["id"] == str(public_id)
        assert item["inBank"] is True
        paper_ids.append(UUID(created.json()["id"]))

    async with session_factory() as session:
        rows = (
            await session.execute(
                select(PaperItem.tenant_id, PaperItem.question_id).where(PaperItem.paper_id.in_(paper_ids))
            )
        ).all()
        question_rows = (
            await session.execute(
                select(func.count()).select_from(Question).where(Question.stem == "源卷第 1 题：1 + 1 = ?")
            )
        ).scalar_one()
    assert {tenant for tenant, _ in rows} == {env.other, env.home}
    assert {question_id for _, question_id in rows} == {public_id}
    assert question_rows == 2  # 源题 + 一份公共题，组卷没有再复制

    printed = await client.get(f"/papers/{paper_ids[0]}/print-data", headers=_auth(token_c))
    assert printed.status_code == 200, printed.text
    [print_item] = printed.json()["items"]
    assert print_item["questionId"] == str(public_id)
    assert "/public?" in print_item["assets"][0]["url"]

    # 运营列表：引用数跨租户累计。
    listed = await client.get("/platform/public-questions", headers=_ops(mint_token))
    assert listed.status_code == 200, listed.text
    [row] = [item for item in listed.json()["items"] if item["id"] == str(public_id)]
    assert row["paperItemCount"] == 2
    assert row["assignmentItemCount"] == 0
    assert row["status"] == "public"
    assert row["adoptedFromTenantName"] == "示例一中"
    assert row["adoptedFromId"] == str(env.school_q)

    # 运营修正内容 → 引用它的卷打印出新内容（引用而非复制）。
    patched = await client.patch(
        f"/platform/public-questions/{public_id}",
        json={"stem": "修正后的题干", "tags": ["一次函数"]},
        headers=_ops(mint_token),
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["stem"] == "修正后的题干"
    assert [tag["name"] for tag in patched.json()["tags"]] == ["一次函数"]
    reprinted = await client.get(f"/papers/{paper_ids[1]}/print-data", headers=_auth(token_a))
    assert reprinted.json()["items"][0]["stem"] == "修正后的题干"
    async with session_factory() as session:
        source = await session.get(Question, env.school_q)
        # 终审 M10：修正写一条审计，detail 只记改了哪些字段。
        [update_log] = (
            await session.execute(
                select(AuditLog).where(
                    AuditLog.target_id == str(public_id), AuditLog.action == "public_question.update"
                )
            )
        ).scalars()
    assert source is not None and source.stem == "源卷第 1 题：1 + 1 = ?"
    assert update_log.actor_pool == "ops"
    assert update_log.detail == {"fields": ["stem", "tags"]}
    assert "修正后的题干" not in str(update_log.detail)


async def test_takedown_hides_from_new_picks_but_old_papers_still_print(
    client: AsyncClient, mint_token: MintTokenFn, env: Env, session_factory: SessionFactory
) -> None:
    public_id = await _adopt_one(client, mint_token, env.school_q)
    token_c = mint_token(sub=env.teacher_c)
    created = await client.post("/papers", json=_paper_body([public_id]), headers=_auth(token_c))
    assert created.status_code == 201, created.text
    paper_id = created.json()["id"]

    down = await client.post(f"/platform/public-questions/{public_id}/takedown", headers=_ops(mint_token))
    assert down.status_code == 200, down.text
    assert down.json() == {"id": str(public_id), "status": "taken_down", "changed": True}
    again = await client.post(f"/platform/public-questions/{public_id}/takedown", headers=_ops(mint_token))
    assert again.json()["changed"] is False

    assert await _overview_ids(client, token_c, "public") == set()
    fresh = await client.post("/papers", json=_paper_body([public_id]), headers=_auth(token_c))
    assert fresh.status_code == 422
    assert fresh.json()["code"] == "paper_question_unavailable"

    opened = await client.get(f"/papers/{paper_id}", headers=_auth(token_c))
    assert opened.status_code == 200
    assert opened.json()["items"][0]["inBank"] is False
    printed = await client.get(f"/papers/{paper_id}/print-data", headers=_auth(token_c))
    assert printed.status_code == 200
    assert "/public?" in printed.json()["items"][0]["assets"][0]["url"]

    listed = await client.get(
        "/platform/public-questions", params={"status": "taken_down"}, headers=_ops(mint_token)
    )
    assert [item["id"] for item in listed.json()["items"]] == [str(public_id)]
    assert (
        await client.get("/platform/public-questions", params={"status": "public"}, headers=_ops(mint_token))
    ).json()["items"] == []

    up = await client.post(f"/platform/public-questions/{public_id}/republish", headers=_ops(mint_token))
    assert up.json() == {"id": str(public_id), "status": "public", "changed": True}
    assert await _overview_ids(client, token_c, "public") == {str(public_id)}

    async with session_factory() as session:
        actions = [
            row.action
            for row in (
                await session.execute(
                    select(AuditLog).where(AuditLog.target_id == str(public_id)).order_by(AuditLog.created_at)
                )
            ).scalars()
        ]
    # 只比集合：Windows 时钟粒度粗，同一毫秒的几行 created_at 可能相同，按它排序不稳定。
    assert sorted(actions) == sorted(
        ["public_question.adopt", "public_question.takedown", "public_question.republish"]
    )


async def test_tenants_cannot_edit_or_delete_public_questions(
    client: AsyncClient, mint_token: MintTokenFn, env: Env, session_factory: SessionFactory
) -> None:
    public_id = await _adopt_one(client, mint_token, env.school_q)
    token_c = mint_token(sub=env.teacher_c)
    # 能读。
    assert (await client.get(f"/questions/{public_id}", headers=_auth(token_c))).status_code == 200
    # 不能改、不能改标签、不能删。
    patched = await client.patch(f"/questions/{public_id}", json={"stem": "篡改"}, headers=_auth(token_c))
    assert patched.status_code == 404
    tags = await client.put(f"/questions/{public_id}/tags", json={"names": ["x"]}, headers=_auth(token_c))
    assert tags.status_code == 404
    created = await client.post("/papers", json=_paper_body([public_id]), headers=_auth(token_c))
    assert created.status_code == 201
    deleted = await client.post(
        "/questions/batch-delete", json={"ids": [str(public_id)]}, headers=_auth(token_c)
    )
    assert deleted.status_code == 404
    async with session_factory() as session:
        question = await session.get(Question, public_id)
    assert question is not None and question.stem == "源卷第 1 题：1 + 1 = ?"


async def test_cross_tenant_private_and_school_questions_stay_invisible(
    client: AsyncClient, mint_token: MintTokenFn, env: Env
) -> None:
    await _adopt_one(client, mint_token, env.school_q)
    token_c = mint_token(sub=env.teacher_c)
    ids = await _overview_ids(client, token_c)
    assert str(env.school_q) not in ids and str(env.private_q) not in ids
    approved = await client.get(
        "/questions/approved",
        params=[("ids", str(env.school_q)), ("ids", str(env.private_q))],
        headers=_auth(token_c),
    )
    assert approved.json() == []
    for question_id in (env.school_q, env.private_q):
        assert (await client.get(f"/questions/{question_id}", headers=_auth(token_c))).status_code == 404
    source_url = await client.get("/files/url", params={"key": env.school_q_key}, headers=_auth(token_c))
    assert source_url.status_code == 404


async def test_ops_candidate_pool_lists_school_questions_across_tenants(
    client: AsyncClient, mint_token: MintTokenFn, env: Env
) -> None:
    listed = await client.get("/platform/school-questions", headers=_ops(mint_token))
    assert listed.status_code == 200, listed.text
    items = {item["id"]: item for item in listed.json()["items"]}
    assert set(items) == {str(env.school_q), str(env.mat_q1), str(env.mat_q2), str(env.broken_q)}
    assert items[str(env.school_q)]["tenantName"] == "示例一中"
    assert items[str(env.school_q)]["adoptedQuestionId"] is None
    assert items[str(env.school_q)]["subject"] == "数学"

    public_id = await _adopt_one(client, mint_token, env.school_q)
    adopted = await client.get(
        "/platform/school-questions", params={"adopted": "true"}, headers=_ops(mint_token)
    )
    assert [(item["id"], item["adoptedQuestionId"]) for item in adopted.json()["items"]] == [
        (str(env.school_q), str(public_id))
    ]
    not_adopted = await client.get(
        "/platform/school-questions", params={"adopted": "false"}, headers=_ops(mint_token)
    )
    assert str(env.school_q) not in {item["id"] for item in not_adopted.json()["items"]}
    other_tenant = await client.get(
        "/platform/school-questions", params={"tenantId": str(env.other)}, headers=_ops(mint_token)
    )
    assert other_tenant.json()["items"] == []
    searched = await client.get(
        "/platform/school-questions", params={"q": "第 5 题"}, headers=_ops(mint_token)
    )
    assert [item["id"] for item in searched.json()["items"]] == [str(env.mat_q1)]


# ── 形状与鉴权 ──────────────────────────────────────────────────────────────


async def test_request_shape_errors(client: AsyncClient, mint_token: MintTokenFn, env: Env) -> None:
    ops = _ops(mint_token)
    empty = await client.post("/platform/public-questions/adopt", json={"questionIds": []}, headers=ops)
    assert empty.status_code == 422 and empty.json()["code"] == "validation_failed"
    too_many = await client.post(
        "/platform/public-questions/adopt",
        json={"questionIds": [str(uuid4()) for _ in range(51)]},
        headers=ops,
    )
    assert too_many.status_code == 422
    public_id = await _adopt_one(client, mint_token, env.school_q)
    null_stem = await client.patch(
        f"/platform/public-questions/{public_id}", json={"stem": None}, headers=ops
    )
    assert null_stem.status_code == 422 and null_stem.json()["code"] == "validation_failed"
    extra = await client.patch(f"/platform/public-questions/{public_id}", json={"number": "9"}, headers=ops)
    assert extra.status_code == 422
    missing = await client.get(f"/platform/public-questions/{uuid4()}", headers=ops)
    assert missing.status_code == 404 and missing.json()["code"] == "not_found"
    # 校本源题不是公共题库的题。
    not_public = await client.post(f"/platform/public-questions/{env.school_q}/takedown", headers=ops)
    assert not_public.status_code == 404
    bad_status = await client.get("/platform/public-questions", params={"status": "gone"}, headers=ops)
    assert bad_status.status_code == 422
    # 没有删除端点。
    no_delete = await client.delete(f"/platform/public-questions/{public_id}", headers=ops)
    assert no_delete.status_code == 405


async def test_business_token_gets_404_on_platform_public_bank(
    client: AsyncClient, mint_token: MintTokenFn, env: Env
) -> None:
    token = _auth(mint_token(sub=env.teacher_a))
    question_id = uuid4()
    for method, path in [
        ("GET", "/platform/school-questions"),
        ("POST", "/platform/public-questions/adopt"),
        ("GET", "/platform/public-questions"),
        ("GET", f"/platform/public-questions/{question_id}"),
        ("PATCH", f"/platform/public-questions/{question_id}"),
        ("POST", f"/platform/public-questions/{question_id}/takedown"),
        ("POST", f"/platform/public-questions/{question_id}/republish"),
    ]:
        body: dict[str, object] | None = {"questionIds": [str(env.school_q)]} if method != "GET" else None
        response = await client.request(method, path, headers=token, json=body)
        assert response.status_code == 404, (method, path, response.status_code)


async def test_assignment_snapshots_reference_public_question_and_survive_takedown(
    client: AsyncClient,
    mint_token: MintTokenFn,
    env: Env,
    session_factory: SessionFactory,
    seeded_class: Any,
) -> None:
    public_id = await _adopt_one(client, mint_token, env.school_q)
    token_a = mint_token(sub=env.teacher_a)
    paper = await client.post("/papers", json=_paper_body([public_id]), headers=_auth(token_a))
    assert paper.status_code == 201, paper.text
    created = await client.post(
        "/assignments",
        json={
            "paperId": paper.json()["id"],
            "title": "公共题作业",
            "classIds": [str(seeded_class.id)],
            "answerMode": "both",
        },
        headers=_auth(token_a),
    )
    assert created.status_code == 201, created.text
    assignment_id = created.json()["id"]
    async with session_factory() as session:
        referenced = (
            (
                await session.execute(
                    select(AssignmentItem.question_id).where(
                        AssignmentItem.assignment_id == UUID(assignment_id)
                    )
                )
            )
            .scalars()
            .all()
        )
    assert list(referenced) == [public_id]

    down = await client.post(f"/platform/public-questions/{public_id}/takedown", headers=_ops(mint_token))
    assert down.status_code == 200
    detail = await client.get(f"/assignments/{assignment_id}", headers=_auth(token_a))
    assert detail.status_code == 200, detail.text
    assert "/public?" in detail.text  # 快照题图按平台文档选公开桶签名

    listed = await client.get("/platform/public-questions", headers=_ops(mint_token))
    [row] = listed.json()["items"]
    assert (row["paperItemCount"], row["assignmentItemCount"]) == (1, 1)
