"""``GET /documents/{id}/review`` —— 审核复合视图（docs/rebuild/10 §2.4b、实施计划 §1.5）。

覆盖：

- **五档一致性 + 没有 variant 行** 的题目在**同一节内**按 ``review_view`` 的权重排序
  （冲突 → 仅视觉 → 仅文字 → 单路降级 → 无 variant → 两路一致），并且 ``both_agree``
  恒为最后一名；
- 状态条计数（``68 题 · 自动入库 44 · 待审 24`` 那份形状）；
- ``fieldDiff`` 从库里那份 **camelCase** JSON 原样读出（``textValue``/``visionValue``/
  ``similarity`` 三个键都在，含 ``similarity=null`` 的选项数组行）；
- ``text_only`` 题从 **text 行**兜底取到 ``agreement``；两条行同时存在时取 **vision 行**；
- 页面图与资产图的 ``imageUrl`` 都签出来了，且指向正确的对象 key；两个 key 都空 → ``null``；
- 就绪的文档 ``reviewReady=true`` / ``integrityFailure=null``；**未就绪的文档照样 200**，
  带 ``reviewReady=false`` + 排第一位的阻断码与编号，``sectionWarnings`` 报节内缺号；
- 跨租户 → 404；某张资产的 key 属于别的租户 → 整条请求 404（**不签出读不到的 URL**）。

断言全部打 HTTP 响应体，不直查库——这个端点的契约就是那份 JSON。
"""

from __future__ import annotations

from typing import Any, NamedTuple, cast
from urllib.parse import parse_qs, urlsplit
from uuid import UUID, uuid4

import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import (
    AnswerSource,
    AnswerStatus,
    AssetKind,
    AssetRole,
    AssetSource,
    ContentKind,
    DocumentStatus,
    ExtractionAgreement,
    ExtractionRunStatus,
    ExtractionVariantSource,
    QuestionStatus,
    QuestionType,
)
from jianti_adapters.db.models.bank import Question, QuestionAsset, QuestionExtractionVariant, QuestionRegion
from jianti_adapters.db.models.ingestion import Document, DocumentSection, ExtractionRun, Page
from jianti_domains.storage_keys import crop_key, page_key
from tests.api.conftest import MintTokenFn, SeededTeacher


def _auth_headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def _url_key(url: str) -> str:
    """从预签名 URL 里取回对象 key（``InMemoryStorage`` 把它放在 ``key`` query 参数里）。

    ``parse_qs`` 会做百分号解码——key 里的 ``/`` 被 ``urlencode`` 编成了 ``%2F``。
    """
    return parse_qs(urlsplit(url).query)["key"][0]


_SHA = "a" * 64
_BBOX = {"x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0}

#: 双路差异的**存储形状**——camelCase，与 ``service.py`` 写入 ``field_diff`` 的那份一致。
#: 最后一行故意给 ``similarity=null``：选项数组做不了相似度，字段是 ``float | None``。
_FIELD_DIFF: list[dict[str, Any]] = [
    {"field": "answer", "textValue": "A", "visionValue": "B", "similarity": 0.0},
    {"field": "stem", "textValue": "文字层题干", "visionValue": "视觉题干", "similarity": 0.82},
    {
        "field": "options",
        "textValue": [["A", "甲"], ["B", "乙"]],
        "visionValue": [["A", "甲"], ["B", "丙"]],
        "similarity": None,
    },
]


class SeededReview(NamedTuple):
    document: Document
    other_tenant_document: Document
    not_ready_document: Document
    pages: list[Page]
    assets: list[QuestionAsset]
    #: 题目：键是 ``number``（"1".."6" 与 "8"，缺 "7"）。
    questions: dict[str, Question]


@pytest_asyncio.fixture(loop_scope="session")
async def seeded_review(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> SeededReview:
    """文档 A（就绪，2 页 2 节 7 题，覆盖五档 + 无 variant）、文档 B（缺第 2 页，未就绪）、

    以及他租户的一份文档（跨租户 404 用）。
    """
    home = seeded_teacher.home_tenant.id
    other = seeded_teacher.other_tenant.id
    async with session_factory() as session:
        document = Document(
            tenant_id=home,
            created_by=seeded_teacher.user.id,
            name="审核样卷",
            mime_type="application/pdf",
            page_count=2,
            status=DocumentStatus.REVIEWING,
            content_kind=ContentKind.WITH_ANSWERS,
        )
        not_ready = Document(
            tenant_id=home,
            created_by=seeded_teacher.user.id,
            name="缺页样卷",
            mime_type="application/pdf",
            page_count=2,
            status=DocumentStatus.REVIEWING,
        )
        other_tenant_document = Document(
            tenant_id=other,
            name="他校样卷",
            mime_type="application/pdf",
            page_count=1,
            status=DocumentStatus.REVIEWING,
        )
        session.add_all([document, not_ready, other_tenant_document])
        await session.flush()

        pages = [
            Page(
                tenant_id=home,
                document_id=document.id,
                page_number=number,
                storage_key=page_key(document.id, number, _SHA, "jpg"),
                width=1000,
                height=1400,
                status="ready",
            )
            for number in (1, 2)
        ]
        # 文档 B 只有第 1 页 → missing_pages=[2]。
        page_b = Page(
            tenant_id=home,
            document_id=not_ready.id,
            page_number=1,
            storage_key=page_key(not_ready.id, 1, _SHA, "jpg"),
            width=1000,
            height=1400,
            status="ready",
        )
        session.add_all([*pages, page_b])
        await session.flush()

        # 页码事实的对照面：每页都有一条跑完的识别 run，pages_ok 才会真。
        session.add_all(
            [
                ExtractionRun(
                    tenant_id=home,
                    document_id=document.id,
                    page_id=page.id,
                    page_number=page.page_number,
                    provider="openai",
                    model="gpt-4o",
                    status=ExtractionRunStatus.COMPLETE,
                )
                for page in pages
            ]
            + [
                ExtractionRun(
                    tenant_id=home,
                    document_id=not_ready.id,
                    page_id=page_b.id,
                    page_number=1,
                    provider="openai",
                    model="gpt-4o",
                    status=ExtractionRunStatus.COMPLETE,
                )
            ]
        )

        section = DocumentSection(
            tenant_id=home,
            document_id=document.id,
            ordinal=1,
            label="第一节",
            subject="数学",
            is_question_section=True,
            page_from=1,
            page_to=1,
        )
        appendix = DocumentSection(
            tenant_id=home,
            document_id=document.id,
            ordinal=2,
            label="考情汇总",
            is_question_section=False,
            page_from=2,
            page_to=2,
        )
        section_b = DocumentSection(
            tenant_id=home, document_id=not_ready.id, ordinal=1, label="第一节", is_question_section=True
        )
        session.add_all([section, appendix, section_b])
        await session.flush()

        def _question(number: str, doc: Document, sec: DocumentSection) -> Question:
            return Question(
                tenant_id=home,
                document_id=doc.id,
                section_id=sec.id,
                number=number,
                type=QuestionType.SINGLE,
                stem=f"题目 {number}",
                answer="A",
                page_number=1,
                bbox=_BBOX,
                status=QuestionStatus.NEEDS_ATTENTION,
                needs_human_review=True,
                confidence=0.9,
            )

        # "7" 故意缺号 → 该节 missing_numbers=[7]。
        questions = {
            number: _question(number, document, section) for number in ("1", "2", "3", "4", "5", "6", "8")
        }
        question_b = _question("1", not_ready, section_b)
        session.add_all([*questions.values(), question_b])
        await session.flush()

        def _variant(
            question: Question,
            source: ExtractionVariantSource,
            agreement: ExtractionAgreement,
            *,
            field_diff: list[dict[str, Any]] | None = None,
            answer_source: AnswerSource | None = None,
        ) -> QuestionExtractionVariant:
            return QuestionExtractionVariant(
                tenant_id=home,
                question_id=question.id,
                source=source,
                payload={"stem": question.stem},
                agreement=agreement,
                field_diff=field_diff,
                answer_source=answer_source,
            )

        conflict = questions["1"]
        vision_only = questions["2"]
        text_only = questions["3"]
        vision_single = questions["4"]
        agree = questions["5"]
        # 两行同时存在且取值**故意不一致**——用来钉住"取 vision 行"这条选择。
        dual_row = questions["6"]

        session.add_all(
            [
                _variant(
                    conflict,
                    ExtractionVariantSource.VISION,
                    ExtractionAgreement.CONFLICT,
                    field_diff=_FIELD_DIFF,
                    answer_source=AnswerSource.INFERRED,
                ),
                _variant(vision_only, ExtractionVariantSource.VISION, ExtractionAgreement.VISION_ONLY),
                # text_only 只有 text 行（路径 A 找到了、视觉没发出 question 事件）。
                _variant(
                    text_only,
                    ExtractionVariantSource.TEXT,
                    ExtractionAgreement.TEXT_ONLY,
                    answer_source=AnswerSource.INFERRED,
                ),
                _variant(
                    vision_single, ExtractionVariantSource.VISION, ExtractionAgreement.VISION_SINGLE
                ),
                _variant(agree, ExtractionVariantSource.VISION, ExtractionAgreement.BOTH_AGREE),
                _variant(dual_row, ExtractionVariantSource.VISION, ExtractionAgreement.BOTH_AGREE),
                _variant(dual_row, ExtractionVariantSource.TEXT, ExtractionAgreement.CONFLICT),
                _variant(question_b, ExtractionVariantSource.VISION, ExtractionAgreement.BOTH_AGREE),
                # questions["8"] 刻意没有 variant 行。
            ]
        )

        cropped = QuestionAsset(
            tenant_id=home,
            question_id=conflict.id,
            page_id=pages[0].id,
            kind=AssetKind.FIGURE,
            role=AssetRole.QUESTION,
            source=AssetSource.RENDERED_CROP,
            source_key=None,
            crop_key=crop_key(document.id, conflict.id, uuid4()),
            bbox=_BBOX,
            position=0,
        )
        keyless = QuestionAsset(
            tenant_id=home,
            question_id=vision_only.id,
            page_id=pages[0].id,
            kind=AssetKind.FIGURE,
            role=AssetRole.QUESTION,
            source_key=None,
            crop_key=None,
            bbox=_BBOX,
            position=0,
        )
        session.add_all([cropped, keyless])
        await session.flush()

        session.add(
            QuestionRegion(
                tenant_id=home,
                question_id=conflict.id,
                page_id=pages[1].id,
                page_number=2,
                bbox={"x": 0.1, "y": 0.2, "width": 0.3, "height": 0.4},
                position=0,
            )
        )
        await session.commit()

        return SeededReview(
            document=document,
            other_tenant_document=other_tenant_document,
            not_ready_document=not_ready,
            pages=pages,
            assets=[cropped, keyless],
            questions=questions,
        )


async def _get_review(client: AsyncClient, token: str, document_id: UUID) -> dict[str, Any]:
    response = await client.get(f"/documents/{document_id}/review", headers=_auth_headers(token))
    assert response.status_code == 200, response.text
    return cast(dict[str, Any], response.json())


def _questions_by_number(body: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {
        question["number"]: question
        for section in body["sections"]
        for question in section["questions"]
    }


# ── 鉴权与跨租户 ─────────────────────────────────────────────


async def test_review_without_token_is_unauthenticated(client: AsyncClient) -> None:
    response = await client.get(f"/documents/{uuid4()}/review")
    assert response.status_code == 401


async def test_review_missing_document_is_not_found(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(f"/documents/{uuid4()}/review", headers=_auth_headers(token))
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_review_cross_tenant_document_is_not_found(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_review: SeededReview,
) -> None:
    """他租户的文档对当前教师一律 404（不是 403）——全系统规则。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(
        f"/documents/{seeded_review.other_tenant_document.id}/review",
        headers=_auth_headers(token),
    )
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


# ── 分节、排序、统计 ─────────────────────────────────────────


async def test_review_sections_carry_metadata_missing_numbers_and_ordered_questions(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_review: SeededReview,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    body = await _get_review(client, token, seeded_review.document.id)

    assert [section["ordinal"] for section in body["sections"]] == [1, 2]
    first, appendix = body["sections"]
    assert first["label"] == "第一节"
    assert first["subject"] == "数学"
    assert first["isQuestionSection"] is True
    assert first["pageFrom"] == 1
    assert first["pageTo"] == 1
    # 决策 18：缺号是服务端算好的提示（"7" 缺），不阻断就绪。
    assert first["missingNumbers"] == [7]
    # 非题目节照旧出现在列表里，只是没有题、也没有缺号。
    assert appendix["isQuestionSection"] is False
    assert appendix["missingNumbers"] == []
    assert appendix["questions"] == []

    # 权重序：冲突 → 仅视觉 → 仅文字 → 单路降级 → 无 variant → 两路一致（恒最后）。
    assert [(q["number"], q["agreement"]) for q in first["questions"]] == [
        ("1", "conflict"),
        ("2", "vision_only"),
        ("3", "text_only"),
        ("4", "vision_single"),
        ("8", None),
        ("5", "both_agree"),
        ("6", "both_agree"),
    ]


async def test_review_stats_match_the_status_bar(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_review: SeededReview,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    body = await _get_review(client, token, seeded_review.document.id)

    assert body["stats"] == {
        "questionCount": 7,
        "autoIngestCount": 2,
        "pendingCount": 5,
        "conflictCount": 1,
        "visionOnlyCount": 1,
        "textOnlyCount": 1,
        "visionSingleCount": 1,
    }


# ── 逐题的投影：variant 行、标签、资产、框选 ─────────────────────


async def test_review_conflict_question_carries_field_diff_and_answer_source(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_review: SeededReview,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    body = await _get_review(client, token, seeded_review.document.id)
    question = _questions_by_number(body)["1"]

    assert question["agreement"] == "conflict"
    assert question["answerSource"] == "inferred"
    # 库里这份 field_diff 是 10d 之前的形状（没有 suspicious 键）——读出来补成 false。
    assert question["fieldDiff"] == [
        {"field": "answer", "textValue": "A", "visionValue": "B", "similarity": 0.0, "suspicious": False},
        {
            "field": "stem",
            "textValue": "文字层题干",
            "visionValue": "视觉题干",
            "similarity": 0.82,
            "suspicious": False,
        },
        {
            "field": "options",
            "textValue": [["A", "甲"], ["B", "乙"]],
            "visionValue": [["A", "甲"], ["B", "丙"]],
            "similarity": None,
            "suspicious": False,
        },
    ]
    # T3 的 tags 字段在复合视图里的每一道题上都在（本用例没种标签 → 空列表）。
    assert question["tags"] == []
    assert len(question["regions"]) == 1
    region = question["regions"][0]
    assert region["pageId"] == str(seeded_review.pages[1].id)
    assert region["pageNumber"] == 2
    assert region["bbox"] == {"x": 0.1, "y": 0.2, "width": 0.3, "height": 0.4}
    assert region["position"] == 0


async def test_review_text_only_question_falls_back_to_the_text_row(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_review: SeededReview,
) -> None:
    """``text_only`` 题只有 text 行——取不到它的话这道题会变成 ``agreement=null``。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    body = await _get_review(client, token, seeded_review.document.id)
    question = _questions_by_number(body)["3"]

    assert question["agreement"] == "text_only"
    assert question["answerSource"] == "inferred"
    assert question["fieldDiff"] == []


async def test_review_prefers_the_vision_row_when_both_exist(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_review: SeededReview,
) -> None:
    """两条 variant 行都在、取值**故意不一致**时取 vision 行（管道主路径行）。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    body = await _get_review(client, token, seeded_review.document.id)
    assert _questions_by_number(body)["6"]["agreement"] == "both_agree"


async def test_review_question_without_variant_rows_is_null_not_vision_single(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_review: SeededReview,
) -> None:
    """没有 variant 行 ≠ ``vision_single``：前者是"没有双路信息"，后者是管道报告的降级。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    body = await _get_review(client, token, seeded_review.document.id)
    question = _questions_by_number(body)["8"]

    assert question["agreement"] is None
    assert question["answerSource"] is None
    assert question["fieldDiff"] == []
    assert question["assets"] == []
    assert question["regions"] == []


# ── 签名：页面图 + 资产图 ────────────────────────────────────


async def test_review_signs_every_page_and_asset_image_url(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_review: SeededReview,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    body = await _get_review(client, token, seeded_review.document.id)

    assert [page["pageNumber"] for page in body["pages"]] == [1, 2]
    for page, stored in zip(body["pages"], seeded_review.pages, strict=True):
        assert page["width"] == 1000
        assert page["height"] == 1400
        assert page["status"] == "ready"
        assert page["imageUrl"].startswith("http")
        assert _url_key(page["imageUrl"]) == stored.storage_key

    cropped, _keyless = seeded_review.assets
    conflict, vision_only = _questions_by_number(body)["1"], _questions_by_number(body)["2"]
    assert _url_key(conflict["assets"][0]["imageUrl"]) == cropped.crop_key
    assert conflict["assets"][0]["role"] == "question"
    # 两个 key 都空的资产给 null，不是空串、也不是漏签。
    assert vision_only["assets"][0]["imageUrl"] is None


async def test_review_404s_instead_of_signing_a_cross_tenant_key(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_review: SeededReview,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """资产指向**别的租户**文档的对象 key 时，整条请求 404——调用方读不到的 key 不签 URL。"""
    async with session_factory() as session:
        question = seeded_review.questions["2"]
        session.add(
            QuestionAsset(
                tenant_id=question.tenant_id,
                question_id=question.id,
                kind=AssetKind.FIGURE,
                role=AssetRole.QUESTION,
                source=AssetSource.RENDERED_CROP,
                crop_key=crop_key(seeded_review.other_tenant_document.id, question.id, uuid4()),
                bbox=_BBOX,
                position=1,
            )
        )
        await session.commit()

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(
        f"/documents/{seeded_review.document.id}/review", headers=_auth_headers(token)
    )
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


# ── 就绪判定：ready 与 not-ready 都是 200 ────────────────────


async def test_review_ready_document_reports_no_failure_and_no_warnings(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_review: SeededReview,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    body = await _get_review(client, token, seeded_review.document.id)

    assert body["reviewReady"] is True
    assert body["integrityFailure"] is None
    # 节内缺号（"7"）是警告通道，不阻断就绪。
    assert body["sectionWarnings"] == [
        {"sectionId": str(body["sections"][0]["id"]), "missingNumbers": [7]}
    ]
    assert body["document"]["id"] == str(seeded_review.document.id)
    assert body["document"]["name"] == "审核样卷"
    assert body["document"]["contentKind"] == "with_answers"


async def test_review_not_ready_document_still_returns_the_full_payload(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_review: SeededReview,
) -> None:
    """未就绪照样 200 + 完整 payload——原因在 ``integrityFailure`` 里，不是抛错吞掉。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    body = await _get_review(client, token, seeded_review.not_ready_document.id)

    assert body["reviewReady"] is False
    # 只有第 1 页的页面行 → 缺第 2 页，优先级链里 missing_pages 排第一。
    # ``code`` 是 ``IntegrityCode`` 的字面值（前端只认它，不认消息文案）。
    assert body["integrityFailure"] == {"code": "missing_pages", "numbers": [2]}
    assert body["sectionWarnings"] == []
    # 题目与统计照旧给全（未就绪不是"没数据"）。
    assert body["stats"]["questionCount"] == 1
    assert body["stats"]["autoIngestCount"] == 1
    assert _questions_by_number(body)["1"]["agreement"] == "both_agree"
    assert [page["pageNumber"] for page in body["pages"]] == [1]


async def test_review_carries_the_existing_question_out_fields(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_review: SeededReview,
) -> None:
    """``QuestionOut`` 的既有字段在复合视图里逐字带上（不是只有新加的四个）。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    body = await _get_review(client, token, seeded_review.document.id)
    question = _questions_by_number(body)["1"]

    assert question["status"] == QuestionStatus.NEEDS_ATTENTION.value
    assert question["needsHumanReview"] is True
    assert question["answerStatus"] == AnswerStatus.PRESENT.value
    assert question["type"] == QuestionType.SINGLE.value
    assert question["bbox"] == _BBOX
    assert question["documentId"] == str(seeded_review.document.id)


async def test_review_question_without_a_bbox_is_null_not_500(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_review: SeededReview,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """识题管道按 08 的约定**不输出**题目整体范围，入库的 ``bbox`` 是 ``{}``——审核复合视图

    必须照常返回（``bbox: null``，框选交给教师），而不是整页 500（10c 验收实测到的）。
    """
    source = seeded_review.questions["1"]
    async with session_factory() as session:
        session.add(
            Question(
                tenant_id=source.tenant_id,
                document_id=source.document_id,
                section_id=source.section_id,
                number="9",
                type=QuestionType.SINGLE,
                stem="管道产出的题，没有整体范围",
                answer="A",
                page_number=1,
                bbox={},
                status=QuestionStatus.NEEDS_ATTENTION,
                needs_human_review=True,
                confidence=0.9,
            )
        )
        await session.commit()

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    url = f"/documents/{seeded_review.document.id}/review"
    response = await client.get(url, headers=_auth_headers(token))
    assert response.status_code == 200
    questions = _questions_by_number(response.json())
    assert questions["9"]["bbox"] is None
    assert questions["1"]["bbox"] == _BBOX
