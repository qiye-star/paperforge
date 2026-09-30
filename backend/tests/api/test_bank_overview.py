"""``GET /bank/overview``、``PUT /bank/profile``、``GET /questions/approved``（docs/rebuild/11 Task 7）。

契约见 §4.1/§4.2。一份固定的题库（``bank`` 夹具）覆盖每个筛选、聚合口径（R5）、卡片口径（R18）与
``BankQuestionOut`` 的每个补充字段；合并组用 10f 的 ``enter_bank_for_document`` 现造。PostgreSQL 上的
检索（``ILIKE ... ESCAPE``、``length(number)`` 自然序、``NULLIF`` 分组）另见
``tests/integration/test_bank_search.py``。
"""

from __future__ import annotations

from collections.abc import Iterator
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID, uuid4

import pytest
from httpx import AsyncClient
from sqlalchemy import event, select
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker

from jianti_adapters.bank.question_groups import enter_bank_for_document
from jianti_adapters.bank.snapshots import load_variation_source
from jianti_adapters.db.enums import (
    AnswerStatus,
    AssetKind,
    AssetRole,
    DocumentStatus,
    QuestionStatus,
    QuestionType,
    TagSource,
    VariationCandidateStatus,
)
from jianti_adapters.db.models.bank import (
    MaterialAsset,
    Question,
    QuestionAsset,
    QuestionFolder,
    QuestionMaterial,
    QuestionTag,
    Tag,
    VariationCandidate,
    VariationRun,
)
from jianti_adapters.db.models.billing import TenantSettings
from jianti_adapters.db.models.ingestion import Document, DocumentSection
from jianti_adapters.db.models.papers import Paper
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_api.bank_schemas import build_bank_questions
from jianti_api.main import app
from jianti_api.routers import questions as questions_router
from jianti_domains.bank.variations import GENERATED_DOCUMENT_MIME
from jianti_domains.storage_keys import crop_key
from tests.api.conftest import MintTokenFn, SeededTeacher

_T0 = datetime(2026, 9, 1, 8, 0, tzinfo=UTC)
_BBOX = {"x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0}
_OPTIONS = [{"key": "A", "content": "1"}, {"key": "B", "content": "2"}]


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


@dataclass
class _Seeder:
    """往一个 session 里种文档 / 节 / 题，默认值全部合法，只暴露测试关心的字段。"""

    session: AsyncSession
    tenant_id: UUID
    owner_id: UUID | None
    documents: int = 0

    async def document(self, name: str, **fields: Any) -> Document:
        self.documents += 1
        values: dict[str, Any] = {
            "tenant_id": self.tenant_id,
            "created_by": self.owner_id,
            "name": name,
            "mime_type": "application/pdf",
            "page_count": 1,
            "status": DocumentStatus.COMPLETE,
            "created_at": _T0 + timedelta(minutes=self.documents),
        }
        values.update(fields)
        document = Document(**values)
        self.session.add(document)
        await self.session.flush()
        return document

    async def section(
        self, document: Document, *, ordinal: int = 1, subject: str | None = None
    ) -> DocumentSection:
        section = DocumentSection(
            tenant_id=self.tenant_id,
            document_id=document.id,
            ordinal=ordinal,
            label=f"第{ordinal}部分",
            subject=subject,
        )
        self.session.add(section)
        await self.session.flush()
        return section

    async def question(self, section: DocumentSection, number: str, stem: str, **fields: Any) -> Question:
        values: dict[str, Any] = {
            "tenant_id": self.tenant_id,
            "document_id": section.document_id,
            "section_id": section.id,
            "created_by": self.owner_id,
            "number": number,
            "type": QuestionType.SINGLE,
            "stem": stem,
            "options": _OPTIONS,
            "answer": "A",
            "page_number": 1,
            "bbox": _BBOX,
            "status": QuestionStatus.APPROVED,
            "needs_human_review": False,
        }
        values.update(fields)
        question = Question(**values)
        self.session.add(question)
        await self.session.flush()
        return question

    async def tag(self, question: Question, name: str, source: TagSource = TagSource.MANUAL) -> None:
        tag = (
            await self.session.execute(select(Tag).where(Tag.tenant_id == self.tenant_id, Tag.name == name))
        ).scalar_one_or_none()
        if tag is None:
            tag = Tag(tenant_id=self.tenant_id, name=name)
            self.session.add(tag)
            await self.session.flush()
        self.session.add(
            QuestionTag(tenant_id=self.tenant_id, question_id=question.id, tag_id=tag.id, source=source)
        )
        await self.session.flush()


@dataclass
class Bank:
    token: str
    tenant_id: UUID
    docs: dict[str, UUID] = field(default_factory=dict)
    q: dict[str, UUID] = field(default_factory=dict)
    folders: dict[str, UUID] = field(default_factory=dict)
    material_id: UUID | None = None

    def ids(self, *names: str) -> set[str]:
        return {str(self.q[name]) for name in names}


#: 默认检索排序下的全部卡片：文档上传时间倒序 → 节序 → 页码 → length(题号) → 题号。
_ALL_CARDS = ("v1", "b1", "p1", "c1", "m1", "m2", "m4", "m5", "m6", "m10")
_MATH = ("m1", "m2", "m4", "m5", "m6", "m10")


async def _seed_bank(session: AsyncSession, teacher: SeededTeacher) -> Bank:
    tenant_id = teacher.home_tenant.id
    seed = _Seeder(session, tenant_id, teacher.user.id)
    bank = Bank(token="", tenant_id=tenant_id)

    parent = QuestionFolder(tenant_id=tenant_id, name="压轴题")
    session.add(parent)
    await session.flush()
    child = QuestionFolder(tenant_id=tenant_id, name="函数", parent_id=parent.id)
    empty = QuestionFolder(tenant_id=tenant_id, name="Alpha")
    session.add_all([child, empty])
    await session.flush()
    bank.folders = {"parent": parent.id, "child": child.id, "empty": empty.id}

    # ── 七年级数学卷（T0+1）：单学科、有地区教材学校 ─────────────────────────
    math = await seed.document(
        "2024 七年级数学期中卷",
        subject="数学",
        grade="七年级",
        source_region="浙江",
        source_textbook="人教版",
        source_year=2024,
        source_exam_type="月考",
        source_school="实验中学",
    )
    s1 = await seed.section(math)
    m1 = await seed.question(s1, "1", "已知 x+1=2，求 x 的值", folder_id=parent.id)
    await seed.tag(m1, "一次方程", TagSource.AI)
    await seed.tag(m1, "代数")
    for position, role in enumerate((AssetRole.QUESTION, AssetRole.ANSWER)):
        asset_id = uuid4()
        session.add(
            QuestionAsset(
                id=asset_id,
                tenant_id=tenant_id,
                question_id=m1.id,
                kind=AssetKind.FIGURE,
                role=role,
                label="答案图" if role is AssetRole.ANSWER else "题图",
                crop_key=crop_key(math.id, m1.id, asset_id),
                bbox=_BBOX,
                position=position,
            )
        )
    m2 = await seed.question(
        s1, "2", "把 100%_ 折算成小数", type=QuestionType.FILL, options=None, answer="1", folder_id=child.id
    )
    m3 = await seed.question(s1, "3", "还在审核的题", status=QuestionStatus.PENDING, needs_human_review=True)
    material = QuestionMaterial(
        tenant_id=tenant_id,
        document_id=math.id,
        section_id=s1.id,
        content="阅读材料：鲁迅先生的《故乡》节选",
        page_number=1,
        regions=[],
    )
    session.add(material)
    await session.flush()
    material_asset_id = uuid4()
    session.add(
        MaterialAsset(
            id=material_asset_id,
            tenant_id=tenant_id,
            material_id=material.id,
            page_number=1,
            bbox=_BBOX,
            storage_key=crop_key(math.id, material.id, material_asset_id),
        )
    )
    m4 = await seed.question(s1, "4", "文中“我”的心情是", material_id=material.id, material_order=1)
    m5 = await seed.question(s1, "5", "闰土的形象是", material_id=material.id, material_order=0)
    m6 = await seed.question(s1, "6", "待人工核对的题", needs_human_review=None)
    m10 = await seed.question(
        s1,
        "10",
        "证明三角形内角和为 180°",
        type=QuestionType.ANSWER,
        options=None,
        answer="",
        answer_status=AnswerStatus.MISSING,
    )

    # ── 三科联考（T0+2）：文档没学科，按节分物理 / 化学；地区是空串 ───────────────
    multi = await seed.document("三科联考", grade="高一", source_region="")
    physics = await seed.section(multi, ordinal=1, subject="物理")
    chemistry = await seed.section(multi, ordinal=2, subject="化学")
    p1 = await seed.question(physics, "1", "匀速直线运动的速度")
    c1 = await seed.question(chemistry, "1", "氧化还原反应的判断")

    # ── 什么都没填的卷（T0+3）─────────────────────────────────────────────
    blank = await seed.document("无信息卷")
    b1 = await seed.question(await seed.section(blank), "1", "没有学科年级的题")

    # ── 还在审核的卷（T0+4）：里面已通过的题不在题库里 ──────────────────────
    reviewing = await seed.document(
        "审核中的卷", status=DocumentStatus.REVIEWING, subject="数学", grade="七年级"
    )
    r1 = await seed.question(await seed.section(reviewing), "1", "审核中卷里的题")
    await seed.tag(r1, "审核中标签")

    # ── 采用变式时合成的文档（T0+5）────────────────────────────────────────
    generated = await seed.document(
        "AI 变式 · 2024 七年级数学期中卷",
        mime_type=GENERATED_DOCUMENT_MIME,
        page_count=0,
        source_removed_at=_T0,
        subject="数学",
        grade="七年级",
        source_region="浙江",
        source_textbook="人教版",
    )
    v1 = await seed.question(
        await seed.section(generated),
        "1",
        "已知 x+10=20，求 x 的值",
        parent_question_id=m1.id,
        variation_kind="harder:把数值改大",
        variation_review_status="passed",
        variation_review={
            "mode": "multi_agent",
            "status": "passed",
            "score": 88,
            "issues": [],
            "reviewer": "审校模型",
        },
    )

    # ── 另一个租户：什么都不该漏出来 ──────────────────────────────────────
    other = _Seeder(session, teacher.other_tenant.id, None, documents=10)
    foreign_doc = await other.document("他校试卷", subject="数学", grade="七年级")
    foreign = await other.question(await other.section(foreign_doc), "1", "他校的题 鲁迅")
    await other.tag(foreign, "他校标签")

    session.add(Paper(tenant_id=tenant_id, title="期中复习卷"))
    await session.commit()

    bank.docs = {
        "math": math.id,
        "multi": multi.id,
        "blank": blank.id,
        "reviewing": reviewing.id,
        "generated": generated.id,
        "foreign": foreign_doc.id,
    }
    bank.q = {
        "m1": m1.id,
        "m2": m2.id,
        "m3": m3.id,
        "m4": m4.id,
        "m5": m5.id,
        "m6": m6.id,
        "m10": m10.id,
        "p1": p1.id,
        "c1": c1.id,
        "b1": b1.id,
        "r1": r1.id,
        "v1": v1.id,
        "foreign": foreign.id,
    }
    bank.material_id = material.id
    return bank


@pytest.fixture
async def bank(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher, mint_token: MintTokenFn
) -> Bank:
    async with session_factory() as session:
        seeded = await _seed_bank(session, seeded_teacher)
    seeded.token = mint_token(sub=seeded_teacher.user.casdoor_id)
    return seeded


async def _overview(client: AsyncClient, bank: Bank, **params: str) -> dict[str, Any]:
    response = await client.get(
        "/bank/overview", headers=_auth(bank.token), params={"pageSize": "100", **params}
    )
    assert response.status_code == 200, response.text
    body: dict[str, Any] = response.json()
    return body


async def _item_ids(client: AsyncClient, bank: Bank, **params: str) -> set[str]:
    return {item["id"] for item in (await _overview(client, bank, **params))["items"]}


def _item(body: dict[str, Any], question_id: UUID) -> dict[str, Any]:
    return next(item for item in body["items"] if item["id"] == str(question_id))


# ── 列表、统计、分页 ──────────────────────────────────────────────────────────


async def test_default_overview_lists_cards_in_natural_order(client: AsyncClient, bank: Bank) -> None:
    body = await _overview(client, bank)
    assert [item["id"] for item in body["items"]] == [str(bank.q[name]) for name in _ALL_CARDS]
    # 待审题、审核中卷里的题、别的租户的题都不在；材料本身也不是一个条目。
    assert str(bank.material_id) not in {item["id"] for item in body["items"]}
    assert body["pagination"] == {"page": 1, "pageSize": 100, "total": 10, "pageCount": 1}
    # stats 全租户：total 是任何状态的题目行数（含待审与审核中卷里的题），approved 是卡片数。
    assert body["stats"] == {"total": 12, "approved": 10, "withAssets": 1, "papers": 1}
    assert body["profile"] == {"region": "全国", "textbook": "人教版", "grades": []}


async def test_pagination_and_page_size_limit(client: AsyncClient, bank: Bank) -> None:
    body = await _overview(client, bank, pageSize="2", page="2")
    assert [item["id"] for item in body["items"]] == [str(bank.q["p1"]), str(bank.q["c1"])]
    assert body["pagination"] == {"page": 2, "pageSize": 2, "total": 10, "pageCount": 5}
    too_big = await client.get("/bank/overview", headers=_auth(bank.token), params={"pageSize": "101"})
    assert too_big.status_code == 422


@pytest.mark.parametrize(
    ("params", "expected"),
    [
        ({"type": "fill"}, ("m2",)),
        ({"tag": "代数"}, ("m1",)),
        ({"answerStatus": "missing"}, ("m10",)),
        ({"grade": "高一"}, ("p1", "c1")),
        ({"region": "浙江"}, (*_MATH, "v1")),
        ({"textbook": "人教版"}, (*_MATH, "v1")),
        ({"q": "实验中学"}, _MATH),  # 学校
        ({"q": "月考"}, _MATH),  # 考试类型（合成文档没有）
        ({"q": "匀速"}, ("p1",)),  # 题干
        ({"q": "  匀速  "}, ("p1",)),  # 先 trim
        ({"q": "   "}, _ALL_CARDS),  # trim 后为空 = 不检索
        ({"q": "化学"}, ("c1",)),  # 节学科
    ],
)
async def test_each_filter(
    client: AsyncClient, bank: Bank, params: dict[str, str], expected: tuple[str, ...]
) -> None:
    assert await _item_ids(client, bank, **params) == bank.ids(*expected)


async def test_document_filter_and_foreign_documents(client: AsyncClient, bank: Bank) -> None:
    assert await _item_ids(client, bank, documentId=str(bank.docs["multi"])) == bank.ids("p1", "c1")
    assert await _item_ids(client, bank, documentId=str(bank.docs["foreign"])) == set()
    assert await _item_ids(client, bank, documentId=str(bank.docs["reviewing"])) == set()


async def test_folder_filter_counts_only_direct_members(client: AsyncClient, bank: Bank) -> None:
    assert await _item_ids(client, bank, folderId=str(bank.folders["parent"])) == bank.ids("m1")
    assert await _item_ids(client, bank, folderId=str(bank.folders["child"])) == bank.ids("m2")
    unfiled = set(_ALL_CARDS) - {"m1", "m2"}
    assert await _item_ids(client, bank, folderId="unfiled") == bank.ids(*unfiled)
    bad = await client.get("/bank/overview", headers=_auth(bank.token), params={"folderId": "not-a-folder"})
    assert bad.status_code == 422


async def test_blank_filter_values_are_ignored(client: AsyncClient, bank: Bank) -> None:
    """URL 里 ``?tag=&documentId=`` 这种残留当没传，不变成「等于空串」的筛选或 422。"""
    assert await _item_ids(client, bank, tag="", documentId="", folderId="", subject="") == bank.ids(
        *_ALL_CARDS
    )


async def test_text_search_hits_tag_names_material_text_and_document_name(
    client: AsyncClient, bank: Bank
) -> None:
    assert await _item_ids(client, bank, q="一次方程") == bank.ids("m1")  # 标签名（ai 挂的也算）
    assert await _item_ids(client, bank, q="鲁迅") == bank.ids("m4", "m5")  # 材料正文；他校的题不漏
    assert await _item_ids(client, bank, q="三科") == bank.ids("p1", "c1")  # 文档名
    assert await _item_ids(client, bank, q="审核中") == set()  # 审核中卷里的题与标签都不在题库里


@pytest.mark.parametrize("term", ["%", "_", "100%_", "0%"])
async def test_percent_and_underscore_are_literal(client: AsyncClient, bank: Bank, term: str) -> None:
    """只有 m2 的题干含 ``%``/``_``——不转义的话 ``%%%`` 会命中每一道题。"""
    assert await _item_ids(client, bank, q=term) == bank.ids("m2")


# ── 教学范围（学科 + 学段，R5）────────────────────────────────────────────────


async def test_subject_comes_from_the_section_first(client: AsyncClient, bank: Bank) -> None:
    """三学科卷按节分开；空学科的题在任何学科里都显示。"""
    assert await _item_ids(client, bank, subject="物理") == bank.ids("p1", "b1")
    assert await _item_ids(client, bank, subject="化学") == bank.ids("c1", "b1")
    assert await _item_ids(client, bank, subject="数学") == bank.ids(*_MATH, "v1", "b1")
    body = await _overview(client, bank)
    assert _item(body, bank.q["p1"])["document"]["subject"] == "物理"
    assert _item(body, bank.q["c1"])["document"]["subject"] == "化学"
    assert _item(body, bank.q["b1"])["document"]["subject"] is None


@pytest.mark.parametrize(
    ("stage", "expected"),
    [("primary", ("b1",)), ("middle", (*_MATH, "v1", "b1")), ("high", ("p1", "c1", "b1"))],
)
async def test_stage_matches_grade_text_and_empty_grades(
    client: AsyncClient, bank: Bank, stage: str, expected: tuple[str, ...]
) -> None:
    assert await _item_ids(client, bank, stage=stage) == bank.ids(*expected)


async def test_invalid_stage_is_422(client: AsyncClient, bank: Bank) -> None:
    response = await client.get("/bank/overview", headers=_auth(bank.token), params={"stage": "college"})
    assert response.status_code == 422


@pytest.mark.parametrize("dimension", ["grade", "region", "textbook"])
async def test_unset_bucket_matches_null_and_empty_string(
    client: AsyncClient, bank: Bank, dimension: str
) -> None:
    expected = ("b1",) if dimension == "grade" else ("p1", "c1", "b1")  # 三科联考的地区是空串、教材是 NULL
    assert await _item_ids(client, bank, **{dimension: "__unset__"}) == bank.ids(*expected)


async def test_facets_merge_null_and_empty_string_and_follow_the_scope(
    client: AsyncClient, bank: Bank
) -> None:
    facets = (await _overview(client, bank))["facets"]
    assert facets["grades"] == [
        {"value": "七年级", "count": 7},
        {"value": "高一", "count": 2},
        {"value": None, "count": 1},
    ]
    assert facets["regions"] == [{"value": "浙江", "count": 7}, {"value": None, "count": 3}]
    assert facets["textbooks"] == [{"value": "人教版", "count": 7}, {"value": None, "count": 3}]

    physics = (await _overview(client, bank, subject="物理"))["facets"]
    assert physics["grades"] == [{"value": "高一", "count": 1}, {"value": None, "count": 1}]
    assert physics["regions"] == [{"value": None, "count": 2}]


async def test_tags_sources_and_folders_follow_the_scope(client: AsyncClient, bank: Bank) -> None:
    body = await _overview(client, bank, type="fill")  # 其余筛选不影响聚合
    assert body["tags"] == ["一次方程", "代数"]  # 码点序；审核中卷与他校的标签不在
    assert [source["id"] for source in body["sources"]] == [
        str(bank.docs[name]) for name in ("generated", "blank", "multi", "math")
    ]
    math_source = next(source for source in body["sources"] if source["id"] == str(bank.docs["math"]))
    assert math_source == {
        "id": str(bank.docs["math"]),
        "name": "2024 七年级数学期中卷",
        "year": 2024,
        "examType": "月考",
        "region": "浙江",
        "textbook": "人教版",
        "school": "实验中学",
    }
    assert [(folder["name"], folder["questionCount"]) for folder in body["folders"]] == [
        ("Alpha", 0),
        ("函数", 1),
        ("压轴题", 1),  # 只数直属卡片，子文件夹「函数」里的不算
    ]
    folder = next(folder for folder in body["folders"] if folder["name"] == "函数")
    assert folder["parentId"] == str(bank.folders["parent"])

    physics = await _overview(client, bank, subject="物理")
    assert physics["tags"] == []
    assert [source["id"] for source in physics["sources"]] == [
        str(bank.docs["blank"]),
        str(bank.docs["multi"]),
    ]
    assert [folder["questionCount"] for folder in physics["folders"]] == [0, 0, 0]
    assert physics["stats"]["approved"] == 10  # stats 不按范围


# ── BankQuestionOut 的补充字段 ────────────────────────────────────────────────


async def test_card_fields_assets_tags_and_document(client: AsyncClient, bank: Bank) -> None:
    body = await _overview(client, bank)
    m1 = _item(body, bank.q["m1"])
    assert {tag["name"]: tag["source"] for tag in m1["tags"]} == {"一次方程": "ai", "代数": "manual"}
    assert [asset["role"] for asset in m1["assets"]] == ["question", "answer"]
    assert [asset["label"] for asset in m1["assets"]] == ["题图", "答案图"]
    assert all(asset["imageUrl"] for asset in m1["assets"])
    assert m1["document"] == {
        "documentId": str(bank.docs["math"]),
        "documentName": "2024 七年级数学期中卷",
        "subject": "数学",
        "grade": "七年级",
        "year": 2024,
        "examType": "月考",
        "region": "浙江",
        "textbook": "人教版",
        "school": "实验中学",
        "origin": "original",
        "sourceRemoved": False,
    }
    assert m1["isVariation"] is False
    assert m1["variation"] is None
    assert m1["material"] is None
    assert m1["merge"] is None
    assert [source["questionId"] for source in m1["sources"]] == [str(bank.q["m1"])]


async def test_material_is_attached_to_its_member_cards(client: AsyncClient, bank: Bank) -> None:
    body = await _overview(client, bank)
    for name in ("m4", "m5"):
        material = _item(body, bank.q[name])["material"]
        assert material["id"] == str(bank.material_id)
        assert material["content"] == "阅读材料：鲁迅先生的《故乡》节选"
        assert material["memberQuestionIds"] == [str(bank.q["m5"]), str(bank.q["m4"])]  # material_order
        assert [(asset["label"], bool(asset["imageUrl"])) for asset in material["assets"]] == [
            ("材料图", True)
        ]


async def test_variation_fields_and_blocked_reasons(
    client: AsyncClient,
    bank: Bank,
    session_factory: async_sessionmaker[AsyncSession],
    memory_storage: InMemoryStorage,
) -> None:
    body = await _overview(client, bank)
    reasons = {
        name: _item(body, bank.q[name])["variationBlockedReason"] for name in ("m1", "m6", "m10", "v1")
    }
    assert reasons == {"m1": None, "m6": "needs_review", "m10": "answer_missing", "v1": "is_variation"}

    v1 = _item(body, bank.q["v1"])
    assert v1["isVariation"] is True
    assert v1["variation"] == {
        "difficulty": "harder",
        "changeNote": "把数值改大",
        "reviewStatus": "passed",
        "review": {
            "mode": "multi_agent",
            "status": "passed",
            "score": 88,
            "issues": [],
            "reviewer": "审校模型",
        },
    }
    assert v1["document"]["origin"] == "generated"
    assert v1["document"]["sourceRemoved"] is True

    # 不在题库里的题（审核中的卷）题库列表里看不到；组装函数本身照样给出 not_approved。
    async with session_factory() as session:
        r1 = await session.get(Question, bank.q["r1"])
        assert r1 is not None
        [out] = await build_bank_questions(
            session, memory_storage, tenant_id=bank.tenant_id, user_id=None, questions=[r1]
        )
    assert out.variation_blocked_reason == "not_approved"
    assert [tag.name for tag in out.tags] == ["审核中标签"]


async def test_variation_candidates_never_show_up(
    client: AsyncClient, bank: Bank, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    async with session_factory() as session:
        run = VariationRun(
            tenant_id=bank.tenant_id,
            source_question_id=bank.q["m1"],
            source_snapshot_hash="0" * 64,
            idempotency_key="candidate-test-key-0001",
            requested_count=1,
            difficulty="similar",
        )
        session.add(run)
        await session.flush()
        session.add(
            VariationCandidate(
                tenant_id=bank.tenant_id,
                run_id=run.id,
                ordinal=1,
                content_json={"type": "single", "stem": "候选题：独一无二的内容"},
                review_json={},
                status=VariationCandidateStatus.AWAITING_TEACHER,
            )
        )
        await session.commit()
    body = await _overview(client, bank, q="独一无二")
    assert body["items"] == []
    assert (await _overview(client, bank))["stats"]["approved"] == 10
    approved = await client.get("/questions/approved", headers=_auth(bank.token))
    assert "独一无二" not in approved.text


# ── 合并组（R18，10f）─────────────────────────────────────────────────────────

_MERGE_STEM = "下列说法与漫画《过沟》的寓意最接近的一项是（    ）"


async def _merged_pair(
    session_factory: async_sessionmaker[AsyncSession], teacher: SeededTeacher
) -> tuple[dict[str, UUID], dict[str, UUID]]:
    """两份文档里各有同一道题，依次入库：先入库的那份（无答案）先当主版本，有答案的那份一来就换成它。"""
    async with session_factory() as session:
        seed = _Seeder(session, teacher.home_tenant.id, teacher.user.id)
        docs: dict[str, UUID] = {}
        qs: dict[str, UUID] = {}
        for name, answer in (("paper", ""), ("answers", "A")):
            document = await seed.document(f"2021{name}.pdf", subject="语文", grade="七年级")
            question = await seed.question(
                await seed.section(document),
                "1",
                _MERGE_STEM,
                answer=answer,
                answer_status=AnswerStatus.PRESENT if answer else AnswerStatus.MISSING,
            )
            await enter_bank_for_document(session, tenant_id=teacher.home_tenant.id, document=document)
            docs[name], qs[name] = document.id, question.id
        await session.commit()
    return docs, qs


async def test_merged_group_shows_one_card_with_both_sources(
    client: AsyncClient,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
    mint_token: MintTokenFn,
) -> None:
    docs, qs = await _merged_pair(session_factory, seeded_teacher)
    bank = Bank(token=mint_token(sub=seeded_teacher.user.casdoor_id), tenant_id=seeded_teacher.home_tenant.id)
    body = await _overview(client, bank)
    assert [item["id"] for item in body["items"]] == [str(qs["answers"])]  # 只出现主版本一张卡
    card = body["items"][0]
    assert card["merge"]["isMain"] is True
    assert [source["questionId"] for source in card["sources"]] == [str(qs["answers"]), str(qs["paper"])]
    assert body["stats"]["approved"] == 1
    assert body["stats"]["total"] == 2
    # 「来源」筛选按组成员命中：用非主版本所在的文档也能筛到这张卡；来源列表两份文档都在。
    assert await _item_ids(client, bank, documentId=str(docs["paper"])) == {str(qs["answers"])}
    assert {source["id"] for source in body["sources"]} == {str(docs["paper"]), str(docs["answers"])}
    assert body["facets"]["grades"] == [{"value": "七年级", "count": 1}]

    approved = await client.get(
        "/questions/approved",
        headers=_auth(bank.token),
        params=[("ids", str(qs["paper"])), ("ids", str(qs["answers"]))],
    )
    assert approved.status_code == 200, approved.text
    assert [item["id"] for item in approved.json()] == [str(qs["answers"])]  # 非主版本换成主版本、去重


# ── 教师档案 ──────────────────────────────────────────────────────────────────


async def test_profile_get_does_not_write_and_put_round_trips(
    client: AsyncClient, bank: Bank, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _overview(client, bank)
    async with session_factory() as session:
        assert await session.get(TenantSettings, bank.tenant_id) is None  # GET 不写库

    response = await client.put(
        "/bank/profile",
        headers=_auth(bank.token),
        json={"region": "浙江", "textbook": " 浙教版 ", "grades": ["高二", "七年级"]},
    )
    assert response.status_code == 200, response.text
    assert response.json() == {"region": "浙江", "textbook": "浙教版", "grades": ["高二", "七年级"]}
    assert (await _overview(client, bank))["profile"] == response.json()

    again = await client.put(
        "/bank/profile",
        headers=_auth(bank.token),
        json={"region": "全国", "textbook": "人教版", "grades": []},
    )
    assert again.status_code == 200
    async with session_factory() as session:
        row = await session.get(TenantSettings, bank.tenant_id)
        assert row is not None
        assert (row.preferred_region, row.preferred_textbook, row.preferred_grades) == ("全国", "人教版", [])


@pytest.mark.parametrize(
    ("payload", "detail"),
    [
        ({"region": "火星", "textbook": "人教版", "grades": []}, "地区选项无效"),
        ({"region": "全国", "textbook": "   ", "grades": []}, "教材版本无效"),
        ({"region": "全国", "textbook": "人教版", "grades": ["高一", "高一"]}, "任教年级包含无效选项"),
        ({"region": "全国", "textbook": "人教版", "grades": ["高四"]}, "任教年级包含无效选项"),
    ],
)
async def test_profile_validation_is_422(
    client: AsyncClient, bank: Bank, payload: dict[str, Any], detail: str
) -> None:
    response = await client.put("/bank/profile", headers=_auth(bank.token), json=payload)
    assert response.status_code == 422
    assert response.json()["code"] == "validation_failed"
    assert response.json()["detail"] == detail


async def test_profile_rejects_unknown_fields(client: AsyncClient, bank: Bank) -> None:
    response = await client.put(
        "/bank/profile",
        headers=_auth(bank.token),
        json={"region": "全国", "textbook": "人教版", "grades": [], "school": "x"},
    )
    assert response.status_code == 422


# ── GET /questions/approved ───────────────────────────────────────────────────


async def test_approved_without_ids_returns_all_cards_in_search_order(
    client: AsyncClient, bank: Bank
) -> None:
    response = await client.get("/questions/approved", headers=_auth(bank.token))
    assert response.status_code == 200, response.text
    items = response.json()
    assert [item["id"] for item in items] == [str(bank.q[name]) for name in _ALL_CARDS]
    assert _item({"items": items}, bank.q["m4"])["material"]["memberQuestionIds"] == [
        str(bank.q["m5"]),
        str(bank.q["m4"]),
    ]


async def test_approved_with_ids_keeps_order_and_skips_what_is_not_a_card(
    client: AsyncClient, bank: Bank
) -> None:
    requested = ["m10", "m3", "m1", "foreign", "r1", "m10", "p1"]
    response = await client.get(
        "/questions/approved",
        headers=_auth(bank.token),
        params={"ids": [str(bank.q[name]) for name in requested] + [str(uuid4())]},
    )
    assert response.status_code == 200, response.text
    assert [item["id"] for item in response.json()] == [str(bank.q[name]) for name in ("m10", "m1", "p1")]


async def test_approved_limits(client: AsyncClient, bank: Bank, monkeypatch: pytest.MonkeyPatch) -> None:
    too_many = await client.get(
        "/questions/approved", headers=_auth(bank.token), params=[("ids", str(uuid4())) for _ in range(501)]
    )
    assert too_many.status_code == 422
    monkeypatch.setattr(questions_router, "APPROVED_QUESTIONS_LIMIT", 3)
    capped = await client.get("/questions/approved", headers=_auth(bank.token))
    assert [item["id"] for item in capped.json()] == [str(bank.q[name]) for name in _ALL_CARDS[:3]]


# ── 原题快照（Task 9/10 共用）─────────────────────────────────────────────────


async def test_variation_source_snapshot(
    bank: Bank, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    async with session_factory() as session:
        m1 = await load_variation_source(session, tenant_id=bank.tenant_id, question_id=bank.q["m1"])
        m4 = await load_variation_source(
            session, tenant_id=bank.tenant_id, question_id=bank.q["m4"], lock=True
        )
        p1 = await load_variation_source(session, tenant_id=bank.tenant_id, question_id=bank.q["p1"])
        r1 = await load_variation_source(session, tenant_id=bank.tenant_id, question_id=bank.q["r1"])
        foreign = await load_variation_source(
            session, tenant_id=bank.tenant_id, question_id=bank.q["foreign"]
        )
    assert m1 is not None and m4 is not None and p1 is not None and r1 is not None
    assert foreign is None  # 别的租户的题等于不存在

    assert m1.in_bank is True and r1.in_bank is False
    assert (m1.subject, p1.subject) == ("数学", "物理")
    assert m1.snapshot.id == str(bank.q["m1"])
    assert m1.snapshot.type == "single"
    assert m1.snapshot.tags == ["一次方程", "代数"]  # 码点序
    assert len(m1.snapshot.assets) == 2  # 哈希用全部资产（含答案图），position 序
    assert all(key.startswith(f"documents/{bank.docs['math']}/crops/") for key in m1.snapshot.assets)
    assert [image.origin for image in m1.image_assets] == ["question"]  # 喂模型不含答案图（R9）
    assert m1.image_assets[0].key == m1.snapshot.assets[0]
    assert m1.material_content == ""

    assert m4.material_content == "阅读材料：鲁迅先生的《故乡》节选"
    assert [image.origin for image in m4.image_assets] == ["material"]
    assert m4.snapshot.assets == []  # 材料图不进哈希（R10）


# ── 查询条数与契约 ────────────────────────────────────────────────────────────


@pytest.fixture
def statement_counter(db_engine: AsyncEngine) -> Iterator[list[str]]:
    statements: list[str] = []

    def _count(_conn: Any, _cursor: Any, statement: str, *_args: Any) -> None:
        statements.append(statement)

    event.listen(db_engine.sync_engine, "before_cursor_execute", _count)
    yield statements
    event.remove(db_engine.sync_engine, "before_cursor_execute", _count)


async def test_overview_query_count_does_not_grow_with_the_page(
    client: AsyncClient,
    bank: Bank,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    statement_counter: list[str],
) -> None:
    await _overview(client, bank)
    first = len(statement_counter)

    # 再加 8 张带图、带标签、挂材料的卡片（另一份文档）：查询条数不变。
    async with session_factory() as session:
        seed = _Seeder(session, bank.tenant_id, seeded_teacher.user.id, documents=20)
        document = await seed.document("加量卷", subject="数学", grade="八年级")
        section = await seed.section(document)
        material = QuestionMaterial(
            tenant_id=bank.tenant_id,
            document_id=document.id,
            section_id=section.id,
            content="另一则材料",
            page_number=1,
            regions=[],
        )
        session.add(material)
        await session.flush()
        for index in range(8):
            question = await seed.question(
                section, str(index + 1), f"加量题 {index}", material_id=material.id, material_order=index
            )
            await seed.tag(question, f"加量标签{index}")
            asset_id = uuid4()
            session.add(
                QuestionAsset(
                    id=asset_id,
                    tenant_id=bank.tenant_id,
                    question_id=question.id,
                    kind=AssetKind.FIGURE,
                    role=AssetRole.QUESTION,
                    label="题图",
                    crop_key=crop_key(document.id, question.id, asset_id),
                    bbox=_BBOX,
                )
            )
        await session.commit()

    statement_counter.clear()
    body = await _overview(client, bank)
    assert len(body["items"]) == 18
    assert len(statement_counter) == first, statement_counter
    # 鉴权 2 + 列表 2 + 卡片组装 8（标签、来源、文档、题图、材料 ×3、签名前归属）+ 聚合 5 + 档案 1 = 18；
    # 页上有合并组时来源再多 2 条。
    assert first <= 20, statement_counter


def test_openapi_has_one_short_question_source_model_and_the_bank_source_model() -> None:
    schemas = app.openapi()["components"]["schemas"]
    assert "QuestionSourceOut" in schemas
    assert "BankSourceDocumentOut" in schemas
    assert not [
        name for name in schemas if name.endswith("QuestionSourceOut") and name != "QuestionSourceOut"
    ]
    overview = schemas["BankOverviewOut"]["properties"]
    assert overview["sources"]["items"]["$ref"].endswith("/BankSourceDocumentOut")
    assert overview["items"]["items"]["$ref"].endswith("/BankQuestionOut")
