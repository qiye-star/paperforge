"""08b 第二阶段：清单驱动核实协议在 `service.py` 里的接线。

与 `test_extraction_service.py`（旧协议，逐题流式自报总数）平行的一组测试，同样只用
Port 的假实现跑通，不起 FastAPI、不连真实数据库。这里只测试新协议特有的行为——
`assemble_extraction_request(verify_protocol_enabled=...)` 的协议选择、`verify`/
`extra` 事件的落库、以及 `_reconcile_success` 按 `state.protocol` 分流到
`build_verification_report()`。旧协议本身的既有测试保持不变，见 `test_extraction_
service.py`——这份文件不重复覆盖那些场景。
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from dataclasses import replace
from typing import Any
from uuid import UUID, uuid4

from pydantic import SecretStr

from jianti_adapters.models.fake import ScriptedModel
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_core.errors import ExtractionProtocolError
from jianti_domains.enums import (
    AnswerStatus,
    AssetRole,
    ContentKind,
    ExtractionAgreement,
    ExtractionVariantSource,
    LooseImageReason,
    MaterialOrigin,
    QuestionStatus,
    RegionSource,
)
from jianti_domains.ingestion.ports import ExtractionContext, LooseImageCandidate, SourcePage
from jianti_domains.ingestion.prompts import SYSTEM_PROMPT, VERIFY_SYSTEM_PROMPT
from jianti_domains.ingestion.schema import (
    DiagnosticKind,
    LooseImageNeighbor,
    ParseDiagnostic,
    ParsedImage,
    ParsedLooseImage,
    ParsedMaterial,
    ParsedSpan,
    ParseResult,
    SpanPart,
)
from jianti_domains.ingestion.service import (
    AssembledExtraction,
    assemble_extraction_request,
    reconcile_document,
    run_extraction_stream,
)
from jianti_domains.model_calls import ModelPrices, ModelProfileScope, ModelProtocol, ResolvedModelProfile
from jianti_domains.ports import ModelDelta
from jianti_domains.storage_keys import bucket_for, page_key, parse_key
from tests.unit._extraction_factories import parsed_question, parsed_section
from tests.unit._fake_extraction import FakeCropper, FakeExtractionRepository

#: 满足 `degrade.should_degrade_to_vision_single` 的文字长度下限（100 字符）——
#: 纯中文、无乱码，重复拼接到明显超过阈值，不需要在每条测试里各自凑字数。
_LONG_TEXT = "这是一段用于满足路径A文字层长度要求的示例文本。" * 6


def _pages(document_id: UUID, count: int = 1) -> tuple[SourcePage, ...]:
    return tuple(
        SourcePage(
            id=uuid4(),
            page_number=n,
            storage_key=page_key(document_id, n, "0" * 64, "jpg"),
            width=800,
            height=1200,
            byte_size=1,
            text_layer={"text": _LONG_TEXT},
        )
        for n in range(1, count + 1)
    )


async def _seed_pages(storage: InMemoryStorage, tenant_id: UUID, pages: Sequence[SourcePage]) -> None:
    for page in pages:
        bucket = bucket_for(parse_key(page.storage_key), tenant_id=tenant_id)
        payload = b"\xff\xd8\xff" + bytes(64)
        await storage.put_bytes(page.storage_key, payload, bucket=bucket, content_type="image/jpeg")


def _context(
    *,
    tenant_id: UUID,
    document_id: UUID,
    pages: tuple[SourcePage, ...],
    text_parse_result: ParseResult | None,
    approved_keys: frozenset[tuple[UUID, str]] = frozenset(),
) -> ExtractionContext:
    return ExtractionContext(
        tenant_id=tenant_id,
        document_id=document_id,
        document_name="示例卷.pdf",
        page_count=len(pages),
        subject=None,
        grade=None,
        content_kind=None,
        created_by=None,
        profile_id=None,
        pages=pages,
        sections=(),
        approved_keys=approved_keys,
        allowed_tags=(),
        text_parse_result=text_parse_result,
    )


def _profile() -> ResolvedModelProfile:
    return ResolvedModelProfile(
        profile_id=uuid4(),
        display_name="测试模型",
        protocol=ModelProtocol.ANTHROPIC_MESSAGES,
        scope=ModelProfileScope.PLATFORM,
        base_url="https://example.invalid",
        model="claude-test",
        api_key=SecretStr("sk-test"),
        timeout_seconds=60.0,
        is_multimodal=True,
        prices=ModelPrices(),
    )


def _text_result(*questions: Any, section_label: str = "第一部分") -> ParseResult:
    return ParseResult(
        source=ExtractionVariantSource.TEXT,
        content_kind=None,
        sections=(parsed_section(1, section_label),),
        questions=questions,
    )


def _verify_event(manifest_id: str, action: str, *, corrections: dict[str, Any] | None = None) -> str:
    payload: dict[str, Any] = {"event": "verify", "manifestId": manifest_id, "action": action}
    if corrections is not None:
        payload["corrections"] = corrections
    return json.dumps(payload, ensure_ascii=False)


def _extra_event(**question: Any) -> str:
    return json.dumps({"event": "extra", "question": question}, ensure_ascii=False)


_DONE_EVENT = '{"event":"done"}'


# ── 协议选择 ─────────────────────────────────────────────────────


async def test_verify_protocol_used_when_enabled_and_text_result_available() -> None:
    tenant_id, document_id = uuid4(), uuid4()
    pages = _pages(document_id)
    storage = InMemoryStorage()
    await _seed_pages(storage, tenant_id, pages)
    text_result = _text_result(parsed_question(section_label="第一部分", number="1", stem="已知集合 A"))
    ctx = _context(tenant_id=tenant_id, document_id=document_id, pages=pages, text_parse_result=text_result)
    repo = FakeExtractionRepository(context=ctx)

    plan = await assemble_extraction_request(
        repo=repo, storage=storage, profile=_profile(), verify_protocol_enabled=True
    )

    assert isinstance(plan, AssembledExtraction)
    assert plan.state.protocol == "verify"
    assert plan.state.manifest is not None
    assert [item.manifest_id for item in plan.state.manifest.items] == ["s1-q1"]
    assert plan.request.system == VERIFY_SYSTEM_PROMPT
    assert "s1-q1" in plan.request.text
    # verify 协议在 assemble 阶段就确定了节结构与"总题数"——不像旧协议要等 meta 事件。
    assert plan.state.question_total == 1
    assert plan.state.sections == text_result.sections
    assert "第一部分" in plan.state.section_ids


async def test_verify_protocol_disabled_by_default_even_with_text_result() -> None:
    tenant_id, document_id = uuid4(), uuid4()
    pages = _pages(document_id)
    storage = InMemoryStorage()
    await _seed_pages(storage, tenant_id, pages)
    text_result = _text_result(parsed_question(section_label="第一部分", number="1"))
    ctx = _context(tenant_id=tenant_id, document_id=document_id, pages=pages, text_parse_result=text_result)
    repo = FakeExtractionRepository(context=ctx)

    plan = await assemble_extraction_request(repo=repo, storage=storage, profile=_profile())

    assert isinstance(plan, AssembledExtraction)
    assert plan.state.protocol == "legacy"
    assert plan.request.system == SYSTEM_PROMPT
    assert plan.state.question_total is None


async def test_verify_protocol_falls_back_to_legacy_without_text_result() -> None:
    tenant_id, document_id = uuid4(), uuid4()
    pages = _pages(document_id)
    storage = InMemoryStorage()
    await _seed_pages(storage, tenant_id, pages)
    ctx = _context(tenant_id=tenant_id, document_id=document_id, pages=pages, text_parse_result=None)
    repo = FakeExtractionRepository(context=ctx)

    plan = await assemble_extraction_request(
        repo=repo, storage=storage, profile=_profile(), verify_protocol_enabled=True
    )

    assert isinstance(plan, AssembledExtraction)
    assert plan.state.protocol == "legacy"
    assert plan.request.system == SYSTEM_PROMPT


# ── confirm / correct / not_visible / extra 落库 ─────────────────


async def test_confirm_correct_not_visible_and_extra_persist_with_expected_agreement() -> None:
    tenant_id, document_id = uuid4(), uuid4()
    pages = _pages(document_id)
    storage = InMemoryStorage()
    await _seed_pages(storage, tenant_id, pages)
    text_result = _text_result(
        parsed_question(section_label="第一部分", number="1", stem="第一题", answer="A"),
        parsed_question(section_label="第一部分", number="2", stem="第二题", answer="B"),
        parsed_question(section_label="第一部分", number="3", stem="第三题", answer="C"),
    )
    ctx = _context(tenant_id=tenant_id, document_id=document_id, pages=pages, text_parse_result=text_result)
    repo = FakeExtractionRepository(context=ctx)

    plan = await assemble_extraction_request(
        repo=repo, storage=storage, profile=_profile(), verify_protocol_enabled=True
    )
    assert isinstance(plan, AssembledExtraction)

    events = [
        _verify_event("s1-q1", "confirm"),
        _verify_event("s1-q2", "correct", corrections={"stem": "修正后的第二题题干"}),
        _verify_event("s1-q3", "not_visible"),
        _extra_event(sectionLabel="第一部分", number="9", stem="清单之外的新题", answer="D"),
        _DONE_EVENT,
    ]
    model = ScriptedModel(deltas=[ModelDelta(text=e) for e in events])
    cropper = FakeCropper()

    state = await run_extraction_stream(plan, model=model, repo=repo, storage=storage, cropper=cropper)

    assert len(model.calls) == 1
    by_number = {draft.number: draft for draft in repo.persisted_questions}
    assert set(by_number) == {"1", "2", "3", "9"}

    confirmed = by_number["1"]
    assert confirmed.agreement is ExtractionAgreement.BOTH_AGREE
    assert confirmed.field_diff is None
    assert confirmed.status is QuestionStatus.APPROVED
    assert confirmed.needs_human_review is False
    assert confirmed.vision_variant_payload is None
    assert confirmed.text_variant_payload is not None

    corrected = by_number["2"]
    assert corrected.agreement is ExtractionAgreement.CONFLICT
    assert corrected.stem == "修正后的第二题题干"
    assert corrected.field_diff is not None
    assert any(d["field"] == "stem" for d in corrected.field_diff)
    assert corrected.vision_variant_payload is not None
    assert corrected.needs_human_review is True

    not_visible = by_number["3"]
    assert not_visible.agreement is ExtractionAgreement.CONFLICT
    assert not_visible.stem == "第三题"  # 未被修正，仍是路径 A 的原始转录
    assert not_visible.field_diff == [
        {"field": "existence", "textValue": "path_a_found_it", "visionValue": "vision_reported_not_visible",
         "similarity": None, "suspicious": False}
    ]
    assert not_visible.needs_human_review is True

    extra = by_number["9"]
    assert extra.agreement is ExtractionAgreement.VISION_ONLY
    assert extra.text_variant_payload is None
    assert extra.vision_variant_payload is not None

    assert state.extra_count == 1
    assert state.matched_text_keys == {("第一部分", "1"), ("第一部分", "2"), ("第一部分", "3")}

    result = await reconcile_document(repo=repo, storage=storage, state=state)
    diagnostics = result.diagnostics
    assert diagnostics["manifestSize"] == 3
    assert diagnostics["confirmed"] == ["s1-q1"]
    assert diagnostics["corrected"] == ["s1-q2"]
    assert diagnostics["notVisible"] == ["s1-q3"]
    assert diagnostics["unresponded"] == []
    assert diagnostics["extraCount"] == 1


async def test_unresponded_manifest_item_falls_back_to_text_only() -> None:
    tenant_id, document_id = uuid4(), uuid4()
    pages = _pages(document_id)
    storage = InMemoryStorage()
    await _seed_pages(storage, tenant_id, pages)
    text_result = _text_result(
        parsed_question(section_label="第一部分", number="1", stem="第一题"),
        parsed_question(section_label="第一部分", number="2", stem="第二题"),
    )
    ctx = _context(tenant_id=tenant_id, document_id=document_id, pages=pages, text_parse_result=text_result)
    repo = FakeExtractionRepository(context=ctx)

    plan = await assemble_extraction_request(
        repo=repo, storage=storage, profile=_profile(), verify_protocol_enabled=True
    )
    assert isinstance(plan, AssembledExtraction)

    events = [_verify_event("s1-q1", "confirm"), _DONE_EVENT]
    model = ScriptedModel(deltas=[ModelDelta(text=e) for e in events])
    cropper = FakeCropper()

    state = await run_extraction_stream(plan, model=model, repo=repo, storage=storage, cropper=cropper)

    assert ("第一部分", "1") in state.completed
    assert ("第一部分", "2") in state.text_only_completed
    by_number = {draft.number: draft for draft in repo.persisted_questions}
    assert by_number["2"].agreement is ExtractionAgreement.TEXT_ONLY

    result = await reconcile_document(repo=repo, storage=storage, state=state)
    # s1-q2 从未被回应——build_verification_report 把它算进 unresponded 诊断，但这不是
    # 失败条件（manifest_size != 0），它已经由 _ingest_text_only_questions 落库为
    # TEXT_ONLY，上面已经断言过。
    assert result.diagnostics["unresponded"] == ["s1-q2"]


async def test_duplicate_verify_response_raises_at_reconcile_not_during_stream() -> None:
    tenant_id, document_id = uuid4(), uuid4()
    pages = _pages(document_id)
    storage = InMemoryStorage()
    await _seed_pages(storage, tenant_id, pages)
    text_result = _text_result(parsed_question(section_label="第一部分", number="1"))
    ctx = _context(tenant_id=tenant_id, document_id=document_id, pages=pages, text_parse_result=text_result)
    repo = FakeExtractionRepository(context=ctx)

    plan = await assemble_extraction_request(
        repo=repo, storage=storage, profile=_profile(), verify_protocol_enabled=True
    )
    assert isinstance(plan, AssembledExtraction)

    events = [_verify_event("s1-q1", "confirm"), _verify_event("s1-q1", "confirm"), _DONE_EVENT]
    model = ScriptedModel(deltas=[ModelDelta(text=e) for e in events])
    cropper = FakeCropper()

    state = await run_extraction_stream(plan, model=model, repo=repo, storage=storage, cropper=cropper)

    # 重复回应不重复落库——第二次到达时 already_seen 短路，persist_question 只被调用一次。
    assert len(repo.persisted_questions) == 1

    try:
        await reconcile_document(repo=repo, storage=storage, state=state)
    except ExtractionProtocolError:
        pass
    else:
        raise AssertionError("重复核实同一个 manifest_id 应当在 reconcile 阶段抛出 ExtractionProtocolError")


async def test_unknown_manifest_id_raises_at_reconcile_not_during_stream() -> None:
    tenant_id, document_id = uuid4(), uuid4()
    pages = _pages(document_id)
    storage = InMemoryStorage()
    await _seed_pages(storage, tenant_id, pages)
    text_result = _text_result(parsed_question(section_label="第一部分", number="1"))
    ctx = _context(tenant_id=tenant_id, document_id=document_id, pages=pages, text_parse_result=text_result)
    repo = FakeExtractionRepository(context=ctx)

    plan = await assemble_extraction_request(
        repo=repo, storage=storage, profile=_profile(), verify_protocol_enabled=True
    )
    assert isinstance(plan, AssembledExtraction)

    events = [_verify_event("s1-q1", "confirm"), _verify_event("s9-q9", "confirm"), _DONE_EVENT]
    model = ScriptedModel(deltas=[ModelDelta(text=e) for e in events])
    cropper = FakeCropper()

    state = await run_extraction_stream(plan, model=model, repo=repo, storage=storage, cropper=cropper)

    # 未知 id 找不到清单条目，没有内容可落库——只有真实那道题被 persist 过。
    assert len(repo.persisted_questions) == 1

    try:
        await reconcile_document(repo=repo, storage=storage, state=state)
    except ExtractionProtocolError:
        pass
    else:
        raise AssertionError("引用不存在的 manifest_id 应当在 reconcile 阶段抛出 ExtractionProtocolError")


async def test_approved_manifest_item_skips_crop_and_persist() -> None:
    tenant_id, document_id = uuid4(), uuid4()
    pages = _pages(document_id)
    storage = InMemoryStorage()
    await _seed_pages(storage, tenant_id, pages)
    section_id = uuid4()
    text_result = _text_result(parsed_question(section_label="第一部分", number="1", stem="已审核过的题"))
    ctx = _context(
        tenant_id=tenant_id,
        document_id=document_id,
        pages=pages,
        text_parse_result=text_result,
        approved_keys=frozenset({(section_id, "1")}),
    )
    repo = FakeExtractionRepository(context=ctx)
    repo._section_ids["第一部分"] = section_id

    plan = await assemble_extraction_request(
        repo=repo, storage=storage, profile=_profile(), verify_protocol_enabled=True
    )
    assert isinstance(plan, AssembledExtraction)

    events = [_verify_event("s1-q1", "confirm"), _DONE_EVENT]
    model = ScriptedModel(deltas=[ModelDelta(text=e) for e in events])
    cropper = FakeCropper()

    state = await run_extraction_stream(plan, model=model, repo=repo, storage=storage, cropper=cropper)

    assert cropper.calls == []
    assert repo.persisted_questions == []
    assert ("第一部分", "1") in state.completed


# ── 旧协议 + 路径 A：纯文字题落库不能覆盖视觉的节 ─────────────────


async def test_legacy_text_only_section_never_reuses_an_ordinal_the_vision_side_already_owns() -> None:
    """真实卷回归：两路各自给节起名（视觉「第一部分 英语选择题」、路径 A「英语部分」），旧协议按
    (节名, 题号) 配不上，路径 A 的题走纯文字落库。`ensure_sections` 按 (document_id, ordinal)
    upsert——沿用路径 A 的 ordinal=1 会把视觉那一节的 label/subject 改写掉，所以新节必须排到末尾。
    """
    tenant_id, document_id = uuid4(), uuid4()
    pages = _pages(document_id)
    storage = InMemoryStorage()
    await _seed_pages(storage, tenant_id, pages)
    text_result = ParseResult(
        source=ExtractionVariantSource.TEXT,
        content_kind=None,
        sections=(parsed_section(1, "英语部分", subject="英语"),),
        questions=(
            parsed_question(section_label="英语部分", number="1", stem="Which city is in the south?"),
        ),
    )
    ctx = _context(tenant_id=tenant_id, document_id=document_id, pages=pages, text_parse_result=text_result)
    repo = FakeExtractionRepository(context=ctx)

    plan = await assemble_extraction_request(repo=repo, storage=storage, profile=_profile())
    assert isinstance(plan, AssembledExtraction)
    assert plan.state.protocol == "legacy"

    events = [
        json.dumps(
            {
                "event": "meta",
                "questionCount": 1,
                "sections": [{"ordinal": 1, "label": "第一部分 英语选择题"}],
            },
            ensure_ascii=False,
        ),
        json.dumps(
            {
                "event": "question",
                "question": {
                    "sectionLabel": "第一部分 英语选择题",
                    "number": "1",
                    "type": "single",
                    "stem": "Which city is in the south?",
                    "firstLinePage": 1,
                    "sourcePages": [1],
                },
            },
            ensure_ascii=False,
        ),
        _DONE_EVENT,
    ]
    model = ScriptedModel(deltas=[ModelDelta(text=e) for e in events])

    state = await run_extraction_stream(plan, model=model, repo=repo, storage=storage, cropper=FakeCropper())

    ensured = [
        section for name, kwargs in repo.calls if name == "ensure_sections" for section in kwargs["sections"]
    ]
    by_ordinal: dict[int, set[str]] = {}
    for section in ensured:
        by_ordinal.setdefault(section.ordinal, set()).add(section.label)
    # 每个 ordinal 只对应一个节名——否则真实仓储的 upsert 会让后写的覆盖先写的。
    assert by_ordinal == {1: {"第一部分 英语选择题"}, 2: {"英语部分"}}
    # 路径 A 的学科等真实信息保留，只是序号挪到末尾。
    moved = next(section for section in ensured if section.label == "英语部分")
    assert moved.subject == "英语"
    assert ("英语部分", "1") in state.text_only_completed


# ── 10d：题目位置 → 自动框（决策 29）─────────────────────────────


def _span(page: int, part: SpanPart, y: float) -> ParsedSpan:
    return ParsedSpan(page_number=page, part=part, bbox={"x": 5.0, "y": y, "width": 90.0, "height": 20.0})


async def test_verified_questions_carry_auto_regions_from_the_text_side_question_part() -> None:
    """题面段（每页一条）变成 auto_text 框；10e 起答案区段也落 region（``part = answer``，排在题面段之后）；
    清单外补报的题没有位置数据。"""
    tenant_id, document_id = uuid4(), uuid4()
    pages = _pages(document_id, count=2)
    storage = InMemoryStorage()
    await _seed_pages(storage, tenant_id, pages)
    spans = (
        _span(1, SpanPart.QUESTION, 70.0),
        _span(2, SpanPart.QUESTION, 5.0),
        _span(2, SpanPart.ANSWER, 30.0),
        _span(9, SpanPart.QUESTION, 5.0),  # 页码不在本文档：丢弃，不是报错
    )
    text_result = _text_result(
        parsed_question(section_label="第一部分", number="1", stem="跨页的题", spans=spans)
    )
    ctx = _context(tenant_id=tenant_id, document_id=document_id, pages=pages, text_parse_result=text_result)
    repo = FakeExtractionRepository(context=ctx)
    plan = await assemble_extraction_request(
        repo=repo, storage=storage, profile=_profile(), verify_protocol_enabled=True
    )
    assert isinstance(plan, AssembledExtraction)

    events = [
        _verify_event("s1-q1", "correct", corrections={"stem": "修正过的跨页题"}),
        _extra_event(sectionLabel="第一部分", number="2", stem="清单之外的新题"),
        _DONE_EVENT,
    ]
    model = ScriptedModel(deltas=[ModelDelta(text=e) for e in events])
    await run_extraction_stream(plan, model=model, repo=repo, storage=storage, cropper=FakeCropper())

    by_number = {draft.number: draft for draft in repo.persisted_questions}
    regions = by_number["1"].regions
    assert [(r.part, r.page_number, r.bbox["y"], r.source) for r in regions] == [
        (SpanPart.QUESTION, 1, 70.0, RegionSource.AUTO_TEXT),
        (SpanPart.QUESTION, 2, 5.0, RegionSource.AUTO_TEXT),
        (SpanPart.ANSWER, 2, 30.0, RegionSource.AUTO_TEXT),
    ]
    assert [r.page_id for r in regions] == [pages[0].id, pages[1].id, pages[1].id]
    assert by_number["2"].regions == ()
    # 文字侧变体载荷带着 spans——审核组合从这里读答案区（answerRegions）。
    payload = by_number["1"].text_variant_payload
    assert payload is not None and len(payload["spans"]) == 4


# ── 10d §三：路径 A 的共用材料在 done 之后落库 ─────────────────────────


async def test_path_a_materials_are_persisted_at_done_with_section_ids_resolved() -> None:
    tenant_id, document_id = uuid4(), uuid4()
    pages = _pages(document_id)
    storage = InMemoryStorage()
    await _seed_pages(storage, tenant_id, pages)
    material = ParsedMaterial(
        material_key="s1-m1",
        section_label="第一部分",
        content="王子猷居山阴……",
        page_number=1,
        spans=(_span(1, SpanPart.QUESTION, 8.0),),
        member_numbers=("1", "2"),
        origin=MaterialOrigin.LEADING,
    )
    orphan = replace(material, material_key="s9-m1", section_label="不存在的节")
    text_result = replace(
        _text_result(
            parsed_question(section_label="第一部分", number="1", stem="第一题"),
            parsed_question(section_label="第一部分", number="2", stem="第二题"),
        ),
        materials=(material, orphan),
    )
    ctx = _context(tenant_id=tenant_id, document_id=document_id, pages=pages, text_parse_result=text_result)
    repo = FakeExtractionRepository(context=ctx)
    plan = await assemble_extraction_request(
        repo=repo, storage=storage, profile=_profile(), verify_protocol_enabled=True
    )
    assert isinstance(plan, AssembledExtraction)
    events = [_verify_event("s1-q1", "confirm"), _verify_event("s1-q2", "confirm"), _DONE_EVENT]
    model = ScriptedModel(deltas=[ModelDelta(text=e) for e in events])

    await run_extraction_stream(plan, model=model, repo=repo, storage=storage, cropper=FakeCropper())

    (batch,) = repo.replaced_materials
    (draft,) = batch  # 节名解析不到的那一则被跳过
    assert (draft.section_id, draft.ordinal, draft.member_numbers, draft.origin) == (
        plan.state.section_ids["第一部分"],
        1,
        ("1", "2"),
        MaterialOrigin.LEADING,
    )
    assert draft.regions == ({"pageNumber": 1, "bbox": {"x": 5.0, "y": 8.0, "width": 90.0, "height": 20.0}},)


async def test_no_text_layer_result_leaves_existing_materials_alone() -> None:
    tenant_id, document_id = uuid4(), uuid4()
    pages = _pages(document_id)
    storage = InMemoryStorage()
    await _seed_pages(storage, tenant_id, pages)
    ctx = _context(tenant_id=tenant_id, document_id=document_id, pages=pages, text_parse_result=None)
    repo = FakeExtractionRepository(context=ctx)
    plan = await assemble_extraction_request(repo=repo, storage=storage, profile=_profile())
    assert isinstance(plan, AssembledExtraction)
    events = [
        json.dumps(
            {"event": "meta", "questionCount": 1, "sections": [{"ordinal": 1, "label": "第一部分"}]},
            ensure_ascii=False,
        ),
        json.dumps(
            {
                "event": "question",
                "question": {
                    "sectionLabel": "第一部分",
                    "number": "1",
                    "type": "single",
                    "stem": "扫描件上的题",
                    "firstLinePage": 1,
                    "sourcePages": [1],
                },
            },
            ensure_ascii=False,
        ),
        _DONE_EVENT,
    ]
    model = ScriptedModel(deltas=[ModelDelta(text=e) for e in events])
    await run_extraction_stream(plan, model=model, repo=repo, storage=storage, cropper=FakeCropper())
    assert repo.replaced_materials == []


# ── 10d：两路一致也不自动入库的两种题 ─────────────────────────────


async def test_both_agree_is_held_for_answerless_and_swallow_flagged_questions() -> None:
    """有答案的卷。2024答案 实测：考情汇总里「1. 考点总结：…」被路径 A 切成题、视觉照单 confirm，
    没有答案也以 both_agree 自动入库；「3. 题目说明」吞掉了下一节的题（路径 A 报了 swallowed_question），
    同样 both_agree。"""
    tenant_id, document_id = uuid4(), uuid4()
    with_answers_text = _LONG_TEXT + "正确答案：A。" * 3
    pages = tuple(replace(page, text_layer={"text": with_answers_text}) for page in _pages(document_id))
    storage = InMemoryStorage()
    await _seed_pages(storage, tenant_id, pages)
    text_result = replace(
        _text_result(
            parsed_question(section_label="第一部分", number="1", stem="考点总结：和往年一致", answer=""),
            parsed_question(section_label="第一部分", number="2", stem="第二题", answer="A"),
            parsed_question(section_label="第一部分", number="3", stem="题目说明：考生回忆", answer="D"),
        ),
        diagnostics=(
            ParseDiagnostic(DiagnosticKind.SWALLOWED_QUESTION, "第一部分", "3", 1, 50.0, "答案：C 项"),
        ),
    )
    ctx = _context(tenant_id=tenant_id, document_id=document_id, pages=pages, text_parse_result=text_result)
    repo = FakeExtractionRepository(context=ctx)
    plan = await assemble_extraction_request(
        repo=repo, storage=storage, profile=_profile(), verify_protocol_enabled=True
    )
    assert isinstance(plan, AssembledExtraction)
    assert plan.state.content_kind is ContentKind.WITH_ANSWERS

    events = [_verify_event(f"s1-q{n}", "confirm") for n in (1, 2, 3)] + [_DONE_EVENT]
    model = ScriptedModel(deltas=[ModelDelta(text=e) for e in events])
    await run_extraction_stream(plan, model=model, repo=repo, storage=storage, cropper=FakeCropper())

    by_number = {draft.number: draft for draft in repo.persisted_questions}
    assert {n: d.agreement for n, d in by_number.items()} == dict.fromkeys(
        ("1", "2", "3"), ExtractionAgreement.BOTH_AGREE
    )
    assert by_number["1"].status is QuestionStatus.PENDING
    assert by_number["1"].needs_human_review is True
    assert by_number["1"].answer_status is AnswerStatus.MISSING
    assert by_number["2"].status is QuestionStatus.APPROVED
    assert by_number["3"].status is QuestionStatus.PENDING
    assert by_number["3"].needs_human_review is True


# ── 10e：待绑定图片在 done 之后落库；答案区里的图是答案图 ────────────────


def _loose_image(page: int, image_id: str, *, after: str | None, suggested: bool) -> ParsedLooseImage:
    return ParsedLooseImage(
        image_id=image_id,
        page_number=page,
        bbox={"x": 15.0, "y": 46.4, "width": 69.0, "height": 4.5},
        native_width=None,
        native_height=None,
        before=LooseImageNeighbor("第一部分", "1"),
        after=LooseImageNeighbor("第一部分", after) if after is not None else None,
        suggested_after=suggested,
        reason=LooseImageReason.AFTER_ANSWER,
    )


async def test_loose_images_are_handed_to_the_repository_at_done_with_candidates_by_section() -> None:
    tenant_id, document_id = uuid4(), uuid4()
    pages = _pages(document_id)
    storage = InMemoryStorage()
    await _seed_pages(storage, tenant_id, pages)
    text_result = replace(
        _text_result(
            parsed_question(section_label="第一部分", number="1", stem="第一题"),
            parsed_question(section_label="第一部分", number="2", stem="下列说法与短文相符的是"),
        ),
        loose_images=(
            _loose_image(1, "img_p0_1", after="2", suggested=True),
            _loose_image(9, "img_p8_1", after=None, suggested=False),  # 页不在本文档：丢弃
        ),
    )
    ctx = _context(tenant_id=tenant_id, document_id=document_id, pages=pages, text_parse_result=text_result)
    repo = FakeExtractionRepository(context=ctx)
    plan = await assemble_extraction_request(
        repo=repo, storage=storage, profile=_profile(), verify_protocol_enabled=True
    )
    assert isinstance(plan, AssembledExtraction)
    events = [_verify_event("s1-q1", "confirm"), _verify_event("s1-q2", "confirm"), _DONE_EVENT]
    model = ScriptedModel(deltas=[ModelDelta(text=e) for e in events])

    await run_extraction_stream(plan, model=model, repo=repo, storage=storage, cropper=FakeCropper())

    (batch,) = repo.replaced_loose_images
    (draft,) = batch
    section_id = plan.state.section_ids["第一部分"]
    assert (draft.page_id, draft.image_key, draft.reason) == (
        pages[0].id,
        "img_p0_1",
        LooseImageReason.AFTER_ANSWER,
    )
    assert draft.candidates == (
        LooseImageCandidate(section_id=section_id, number="2", relation="after", suggested=True),
        LooseImageCandidate(section_id=section_id, number="1", relation="before", suggested=False),
    )
    # 与材料同一时机：全部题落库之后。
    names = [name for name, _ in repo.calls]
    last_persist = max(index for index, name in enumerate(names) if name == "persist_question")
    assert names.index("replace_loose_images") > last_persist


async def test_no_text_layer_result_leaves_existing_loose_images_alone() -> None:
    tenant_id, document_id = uuid4(), uuid4()
    pages = _pages(document_id)
    storage = InMemoryStorage()
    await _seed_pages(storage, tenant_id, pages)
    ctx = _context(tenant_id=tenant_id, document_id=document_id, pages=pages, text_parse_result=None)
    repo = FakeExtractionRepository(context=ctx)
    plan = await assemble_extraction_request(repo=repo, storage=storage, profile=_profile())
    assert isinstance(plan, AssembledExtraction)
    events = [
        json.dumps(
            {"event": "meta", "questionCount": 1, "sections": [{"ordinal": 1, "label": "第一部分"}]},
            ensure_ascii=False,
        ),
        json.dumps(
            {
                "event": "question",
                "question": {
                    "sectionLabel": "第一部分",
                    "number": "1",
                    "type": "single",
                    "stem": "扫描件上的题",
                    "firstLinePage": 1,
                    "sourcePages": [1],
                },
            },
            ensure_ascii=False,
        ),
        _DONE_EVENT,
    ]
    model = ScriptedModel(deltas=[ModelDelta(text=e) for e in events])
    await run_extraction_stream(plan, model=model, repo=repo, storage=storage, cropper=FakeCropper())
    assert repo.replaced_loose_images == []


async def test_images_in_the_answer_zone_are_persisted_as_answer_images() -> None:
    """路径 A 给答案区里、后面还有解析文字的图标 ``roleHint = answer`` → 落库为答案图（组卷时不进学生卷）。"""
    tenant_id, document_id = uuid4(), uuid4()
    pages = _pages(document_id)
    storage = InMemoryStorage()
    await _seed_pages(storage, tenant_id, pages)
    images = (
        ParsedImage(image_id="stem", page_number=1, x=10.0, y=10.0, width=20.0, height=10.0),
        ParsedImage(
            image_id="analysis",
            page_number=1,
            x=10.0,
            y=60.0,
            width=20.0,
            height=10.0,
            role_hint=AssetRole.ANSWER,
        ),
    )
    text_result = _text_result(parsed_question(section_label="第一部分", number="1", images=images))
    ctx = _context(tenant_id=tenant_id, document_id=document_id, pages=pages, text_parse_result=text_result)
    repo = FakeExtractionRepository(context=ctx)
    plan = await assemble_extraction_request(
        repo=repo, storage=storage, profile=_profile(), verify_protocol_enabled=True
    )
    assert isinstance(plan, AssembledExtraction)
    events = (_verify_event("s1-q1", "confirm"), _DONE_EVENT)
    model = ScriptedModel(deltas=[ModelDelta(text=e) for e in events])

    await run_extraction_stream(plan, model=model, repo=repo, storage=storage, cropper=FakeCropper())

    (draft,) = repo.persisted_questions
    assert [(asset.role, asset.label) for asset in draft.assets] == [
        (AssetRole.QUESTION, "题图"),
        (AssetRole.ANSWER, "答案图"),
    ]
