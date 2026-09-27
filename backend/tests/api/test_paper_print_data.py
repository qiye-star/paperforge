"""``GET /papers/{id}/print-data``（docs/plan/12 R12，Task 6）：按 ``variant=student|answers`` 裁剪，

题图预签名 600 秒并带宽高。种子：一题带题图 + 选项图（A、B、D，缺 C）+ 答案图三类图、一则共用材料
（正文 + 材料图）+ 两道属于这则材料的小题。

规则本身（``strip_for_variant``）在 ``tests/unit/test_print_view.py`` 单独测过；这里测端点接线：
学生卷搜不到任何答案/解析文本、答案图 id、答案图 key，解析卷都有；材料在学生卷印正文 + 图，
解析卷 ``content`` 为 ``null`` 且没有图；预签名 600 秒；跨租户 404；``variant`` 非法值 422；
条目改回待复核后仍然打印得出来（打印不过滤题库状态）。

直接用 ``session_factory`` 插行（不经 ``POST /papers``）——这个端点关心的是打印数据的组装，
不是组卷写入规则，省得为了凑「新增条目必须是卡片」（R8）再去把材料/图片也塞进 POST 请求体。
"""

from __future__ import annotations

from typing import Any, NamedTuple
from urllib.parse import quote
from uuid import UUID, uuid4

import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import AssetKind, AssetRole, DocumentStatus, QuestionStatus, QuestionType
from jianti_adapters.db.models.bank import MaterialAsset, Question, QuestionAsset, QuestionMaterial
from jianti_adapters.db.models.ingestion import Document, DocumentSection
from jianti_adapters.db.models.papers import Paper, PaperItem
from tests.api.conftest import MintTokenFn, SeededTeacher

SessionFactory = async_sessionmaker[AsyncSession]

_BBOX = {"x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0}

ANSWER_TEXT = "本题标准答案是丙选项"
ANALYSIS_TEXT = "解析：因为丙选项满足全部条件所以选丙"
FILL_ANSWER_TEXT = "填空题的标准答案是三又二分之一"
FILL_ANALYSIS_TEXT = "解析：代入验证得三又二分之一"
MATERIAL_CONTENT = "阅读下面这段材料：某地区人口普查数据如下……"

_SETTINGS: dict[str, Any] = {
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
            "acceptedTypes": ["single", "multiple", "fill"],
            "defaultScore": 5,
            "scoreSequence": [],
        }
    ],
}


def _auth(mint_token: MintTokenFn) -> dict[str, str]:
    return {"Authorization": f"Bearer {mint_token()}"}


def _crop_key(document_id: UUID, question_id: UUID, asset_id: UUID) -> str:
    return f"documents/{document_id}/crops/{question_id}/{asset_id}.jpg"


class SeededPrintPaper(NamedTuple):
    paper_id: UUID
    other_paper_id: UUID
    question_id: UUID
    fill_question_id: UUID
    answer_asset_id: UUID
    answer_asset_storage_key: str
    question_asset_id: UUID
    option_asset_ids: dict[str, UUID]
    material_id: UUID
    material_asset_id: UUID


@pytest_asyncio.fixture(loop_scope="session")
async def print_paper(session_factory: SessionFactory, seeded_teacher: SeededTeacher) -> SeededPrintPaper:
    async with session_factory() as session:
        document = Document(
            tenant_id=seeded_teacher.home_tenant.id,
            name="打印数据种子卷",
            mime_type="application/pdf",
            page_count=1,
            status=DocumentStatus.COMPLETE,
        )
        session.add(document)
        await session.flush()

        section = DocumentSection(
            tenant_id=seeded_teacher.home_tenant.id, document_id=document.id, ordinal=1, label="第一节"
        )
        session.add(section)
        await session.flush()

        material = QuestionMaterial(
            tenant_id=seeded_teacher.home_tenant.id,
            document_id=document.id,
            section_id=section.id,
            ordinal=0,
            content=MATERIAL_CONTENT,
            page_number=1,
            regions=[],
        )
        session.add(material)
        await session.flush()

        question = Question(
            tenant_id=seeded_teacher.home_tenant.id,
            document_id=document.id,
            section_id=section.id,
            number="19",
            type=QuestionType.SINGLE,
            stem="据材料判断，下列说法正确的是",
            options=[
                {"key": "A", "content": "选项 A 文字"},
                {"key": "B", "content": "选项 B 文字"},
                {"key": "C", "content": "选项 C 文字"},
                {"key": "D", "content": "选项 D 文字"},
            ],
            answer=ANSWER_TEXT,
            analysis=ANALYSIS_TEXT,
            page_number=1,
            bbox=_BBOX,
            status=QuestionStatus.APPROVED,
            material_id=material.id,
            material_order=0,
        )
        fill_question = Question(
            tenant_id=seeded_teacher.home_tenant.id,
            document_id=document.id,
            section_id=section.id,
            number="20",
            type=QuestionType.FILL,
            stem="根据材料，人口密度约为 ____",
            answer=FILL_ANSWER_TEXT,
            analysis=FILL_ANALYSIS_TEXT,
            page_number=1,
            bbox=_BBOX,
            status=QuestionStatus.APPROVED,
            material_id=material.id,
            material_order=1,
        )
        session.add_all([question, fill_question])
        await session.flush()

        question_asset_id = uuid4()
        option_asset_ids = {"A": uuid4(), "B": uuid4(), "D": uuid4()}
        answer_asset_id = uuid4()
        answer_asset_storage_key = _crop_key(document.id, question.id, answer_asset_id)
        session.add(
            QuestionAsset(
                id=question_asset_id,
                tenant_id=seeded_teacher.home_tenant.id,
                question_id=question.id,
                kind=AssetKind.FIGURE,
                role=AssetRole.QUESTION,
                label="题图",
                crop_key=_crop_key(document.id, question.id, question_asset_id),
                native_width=800,
                native_height=600,
                bbox=_BBOX,
                position=0,
            )
        )
        for index, (key, asset_id) in enumerate(option_asset_ids.items(), start=1):
            session.add(
                QuestionAsset(
                    id=asset_id,
                    tenant_id=seeded_teacher.home_tenant.id,
                    question_id=question.id,
                    kind=AssetKind.FIGURE,
                    role=AssetRole.OPTION,
                    option_key=key,
                    label=f"选项 {key} 图",
                    crop_key=_crop_key(document.id, question.id, asset_id),
                    native_width=200,
                    native_height=150,
                    bbox=_BBOX,
                    position=index,
                )
            )
        session.add(
            QuestionAsset(
                id=answer_asset_id,
                tenant_id=seeded_teacher.home_tenant.id,
                question_id=question.id,
                kind=AssetKind.FIGURE,
                role=AssetRole.ANSWER,
                label="答案图",
                crop_key=answer_asset_storage_key,
                native_width=400,
                native_height=300,
                bbox=_BBOX,
                position=4,
            )
        )
        material_asset_id = uuid4()
        session.add(
            MaterialAsset(
                id=material_asset_id,
                tenant_id=seeded_teacher.home_tenant.id,
                material_id=material.id,
                page_number=1,
                bbox=_BBOX,
                storage_key=f"documents/{document.id}/crops/{material.id}/{material_asset_id}.jpg",
                native_width=1000,
                native_height=700,
                position=0,
            )
        )
        await session.flush()

        paper = Paper(
            tenant_id=seeded_teacher.home_tenant.id,
            title="打印数据种子卷",
            subtitle="",
            settings=_SETTINGS,
        )
        other_paper = Paper(
            tenant_id=seeded_teacher.other_tenant.id,
            title="他校的卷",
            subtitle="",
            settings=_SETTINGS,
        )
        session.add_all([paper, other_paper])
        await session.flush()
        session.add_all(
            [
                PaperItem(
                    tenant_id=seeded_teacher.home_tenant.id,
                    paper_id=paper.id,
                    question_id=question.id,
                    position=0,
                    score=5,
                    section_id="choice",
                ),
                PaperItem(
                    tenant_id=seeded_teacher.home_tenant.id,
                    paper_id=paper.id,
                    question_id=fill_question.id,
                    position=1,
                    score=5,
                    section_id="choice",
                ),
            ]
        )
        await session.commit()

        return SeededPrintPaper(
            paper_id=paper.id,
            other_paper_id=other_paper.id,
            question_id=question.id,
            fill_question_id=fill_question.id,
            answer_asset_id=answer_asset_id,
            answer_asset_storage_key=answer_asset_storage_key,
            question_asset_id=question_asset_id,
            option_asset_ids=option_asset_ids,
            material_id=material.id,
            material_asset_id=material_asset_id,
        )


async def _print_data(
    client: AsyncClient, mint_token: MintTokenFn, paper_id: UUID, *, variant: str | None = None
) -> Any:
    params = {} if variant is None else {"variant": variant}
    response = await client.get(
        f"/papers/{paper_id}/print-data", params=params, headers=_auth(mint_token)
    )
    return response


# ── 学生卷 ────────────────────────────────────────────────────────────────────


async def test_student_variant_has_no_answer_text_analysis_or_answer_assets(
    client: AsyncClient, print_paper: SeededPrintPaper, mint_token: MintTokenFn
) -> None:
    response = await _print_data(client, mint_token, print_paper.paper_id, variant="student")
    assert response.status_code == 200, response.text
    body_text = response.text

    # 整个响应体字符串包含断言——不是只看某一个字段。
    assert ANSWER_TEXT not in body_text
    assert ANALYSIS_TEXT not in body_text
    assert FILL_ANSWER_TEXT not in body_text
    assert FILL_ANALYSIS_TEXT not in body_text
    assert str(print_paper.answer_asset_id) not in body_text
    # 答案图的原始存储 key（含 asset id）也不能以任何形式出现——既不是裸字符串，也不是
    # 签名 URL 查询串里 URL 编码之后的形式（这条图本该在剥变体那一步就从待签名列表里消失，
    # 不是"签出来了、只是前端不显示"）。
    assert print_paper.answer_asset_storage_key not in body_text
    assert quote(print_paper.answer_asset_storage_key, safe="") not in body_text

    payload = response.json()
    assert payload["variant"] == "student"
    item = next(i for i in payload["items"] if i["questionId"] == str(print_paper.question_id))
    assert item["answer"] is None
    assert item["analysis"] is None
    roles = [asset["role"] for asset in item["assets"]]
    assert "answer" not in roles
    assert roles == ["question", "option", "option", "option"]


async def test_student_variant_keeps_question_and_option_assets_with_option_keys_and_size(
    client: AsyncClient, print_paper: SeededPrintPaper, mint_token: MintTokenFn
) -> None:
    response = await _print_data(client, mint_token, print_paper.paper_id, variant="student")
    payload = response.json()
    item = next(i for i in payload["items"] if i["questionId"] == str(print_paper.question_id))
    option_assets = [asset for asset in item["assets"] if asset["role"] == "option"]
    assert {asset["optionKey"] for asset in option_assets} == {"A", "B", "D"}
    question_asset = next(asset for asset in item["assets"] if asset["role"] == "question")
    assert question_asset["width"] == 800
    assert question_asset["height"] == 600
    assert question_asset["url"] is not None
    # 缺 C：选项文字列表原样保留全部四个（图片排版是前端的事）。
    assert [option["key"] for option in item["options"]] == ["A", "B", "C", "D"]


async def test_student_variant_material_has_content_and_assets(
    client: AsyncClient, print_paper: SeededPrintPaper, mint_token: MintTokenFn
) -> None:
    response = await _print_data(client, mint_token, print_paper.paper_id, variant="student")
    payload = response.json()
    material = next(m for m in payload["materials"] if m["id"] == str(print_paper.material_id))
    assert material["content"] == MATERIAL_CONTENT
    assert len(material["assets"]) == 1
    assert material["assets"][0]["url"] is not None
    # 材料图同样按 600 秒签（不是题图专属的路径）。
    assert "expires=600" in material["assets"][0]["url"]


# ── 解析卷 ────────────────────────────────────────────────────────────────────


async def test_answers_variant_has_answer_and_analysis_text_and_answer_asset(
    client: AsyncClient, print_paper: SeededPrintPaper, mint_token: MintTokenFn
) -> None:
    response = await _print_data(client, mint_token, print_paper.paper_id, variant="answers")
    assert response.status_code == 200, response.text
    body_text = response.text
    assert ANSWER_TEXT in body_text
    assert ANALYSIS_TEXT in body_text
    assert str(print_paper.answer_asset_id) in body_text

    payload = response.json()
    assert payload["variant"] == "answers"
    item = next(i for i in payload["items"] if i["questionId"] == str(print_paper.question_id))
    assert item["answer"] == ANSWER_TEXT
    assert item["analysis"] == ANALYSIS_TEXT
    roles = [asset["role"] for asset in item["assets"]]
    assert roles.count("answer") == 1


async def test_answers_variant_material_content_is_null_and_no_assets(
    client: AsyncClient, print_paper: SeededPrintPaper, mint_token: MintTokenFn
) -> None:
    response = await _print_data(client, mint_token, print_paper.paper_id, variant="answers")
    payload = response.json()
    material = next(m for m in payload["materials"] if m["id"] == str(print_paper.material_id))
    assert material["content"] is None
    assert material["assets"] == []


# ── 预签名有效期 ──────────────────────────────────────────────────────────────


async def test_asset_urls_are_signed_with_600_second_expiry(
    client: AsyncClient, print_paper: SeededPrintPaper, mint_token: MintTokenFn
) -> None:
    response = await _print_data(client, mint_token, print_paper.paper_id, variant="answers")
    payload = response.json()
    item = next(i for i in payload["items"] if i["questionId"] == str(print_paper.question_id))
    for asset in item["assets"]:
        assert asset["url"] is not None
        assert "expires=600" in asset["url"]


# ── variant 校验 / 跨租户 ──────────────────────────────────────────────────────


async def test_invalid_variant_is_422(
    client: AsyncClient, print_paper: SeededPrintPaper, mint_token: MintTokenFn
) -> None:
    response = await _print_data(client, mint_token, print_paper.paper_id, variant="foo")
    assert response.status_code == 422, response.text


async def test_default_variant_is_student(
    client: AsyncClient, print_paper: SeededPrintPaper, mint_token: MintTokenFn
) -> None:
    response = await _print_data(client, mint_token, print_paper.paper_id)
    assert response.status_code == 200, response.text
    assert response.json()["variant"] == "student"


async def test_cross_tenant_is_404(
    client: AsyncClient, print_paper: SeededPrintPaper, mint_token: MintTokenFn
) -> None:
    response = await _print_data(client, mint_token, print_paper.other_paper_id, variant="student")
    assert response.status_code == 404, response.text


# ── 不过滤题库状态 ────────────────────────────────────────────────────────────


async def test_item_still_prints_after_question_reverts_to_needs_human_review(
    client: AsyncClient,
    print_paper: SeededPrintPaper,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
) -> None:
    async with session_factory() as session:
        await session.execute(
            update(Question)
            .where(Question.id == print_paper.question_id)
            .values(status=QuestionStatus.PENDING, needs_human_review=True)
        )
        await session.commit()

    response = await _print_data(client, mint_token, print_paper.paper_id, variant="student")
    assert response.status_code == 200, response.text
    payload = response.json()
    assert any(i["questionId"] == str(print_paper.question_id) for i in payload["items"])


# ── 脏存储态设置回落（控制方 review：settings_from_stored 必须与 PaperSettingsIO 边界一致，
# 见 jianti_domains.papers.settings 与 tests/unit/test_paper_settings.py）────────────────────

_ONE_SECTION_SETTINGS: dict[str, Any] = {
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
            "acceptedTypes": ["single"],
            "defaultScore": 5,
            "scoreSequence": [],
        }
    ],
}

#: 三种"psql 直接插进去的脏行"形状——完全不合 v1 形状、subject 只有空白、分值字符串是 "NaN"。
DIRTY_SETTINGS_CASES: dict[str, dict[str, Any]] = {
    "empty_object": {},
    "whitespace_subject": {**_ONE_SECTION_SETTINGS, "subject": "   "},
    "nan_score": {
        **_ONE_SECTION_SETTINGS,
        "sections": [{**_ONE_SECTION_SETTINGS["sections"][0], "defaultScore": "NaN"}],
    },
}


class SeededDirtySettingsPapers(NamedTuple):
    paper_ids: dict[str, UUID]


@pytest_asyncio.fixture(loop_scope="session")
async def dirty_settings_papers(
    session_factory: SessionFactory, seeded_teacher: SeededTeacher
) -> SeededDirtySettingsPapers:
    """三份 ``papers.settings`` 直接写成脏 JSON 的卷（不经 ``POST /papers``，那条写路径本来就会拒绝
    这些值——这里模拟的是已经在库里的历史脏数据，或者运维用 ``psql`` 手改过的行）。每份卷各带一道
    合法的题，好让 ``GET /papers/{id}``/打印数据能正常组装出条目，不被"零条目"的另一条规则挡住。
    """
    async with session_factory() as session:
        document = Document(
            tenant_id=seeded_teacher.home_tenant.id,
            name="脏设置种子卷",
            mime_type="application/pdf",
            page_count=1,
            status=DocumentStatus.COMPLETE,
        )
        session.add(document)
        await session.flush()
        section = DocumentSection(
            tenant_id=seeded_teacher.home_tenant.id, document_id=document.id, ordinal=1, label="第一节"
        )
        session.add(section)
        await session.flush()
        question = Question(
            tenant_id=seeded_teacher.home_tenant.id,
            document_id=document.id,
            section_id=section.id,
            number="1",
            type=QuestionType.SINGLE,
            stem="脏设置种子题",
            page_number=1,
            bbox=_BBOX,
            status=QuestionStatus.APPROVED,
        )
        session.add(question)
        await session.flush()

        paper_ids: dict[str, UUID] = {}
        for label, settings in DIRTY_SETTINGS_CASES.items():
            paper = Paper(
                tenant_id=seeded_teacher.home_tenant.id,
                title=f"脏设置卷·{label}",
                subtitle="",
                settings=settings,
            )
            session.add(paper)
            await session.flush()
            session.add(
                PaperItem(
                    tenant_id=seeded_teacher.home_tenant.id,
                    paper_id=paper.id,
                    question_id=question.id,
                    position=0,
                    score=5,
                    section_id="whatever",
                )
            )
            paper_ids[label] = paper.id
        await session.commit()
    return SeededDirtySettingsPapers(paper_ids=paper_ids)


async def test_dirty_stored_settings_fall_back_to_classroom_quiz_on_get_paper(
    client: AsyncClient, dirty_settings_papers: SeededDirtySettingsPapers, mint_token: MintTokenFn
) -> None:
    for label, paper_id in dirty_settings_papers.paper_ids.items():
        response = await client.get(f"/papers/{paper_id}", headers=_auth(mint_token))
        assert response.status_code == 200, (label, response.text)
        assert response.json()["settings"]["presetKey"] == "classroom_quiz", label


async def test_dirty_stored_settings_fall_back_to_classroom_quiz_on_print_data(
    client: AsyncClient, dirty_settings_papers: SeededDirtySettingsPapers, mint_token: MintTokenFn
) -> None:
    for label, paper_id in dirty_settings_papers.paper_ids.items():
        response = await _print_data(client, mint_token, paper_id, variant="student")
        assert response.status_code == 200, (label, response.text)
        assert response.json()["settings"]["presetKey"] == "classroom_quiz", label
