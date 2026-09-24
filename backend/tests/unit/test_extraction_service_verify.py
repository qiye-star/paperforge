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
from typing import Any
from uuid import UUID, uuid4

from pydantic import SecretStr

from jianti_adapters.models.fake import ScriptedModel
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_core.errors import ExtractionProtocolError
from jianti_domains.enums import ExtractionAgreement, ExtractionVariantSource, QuestionStatus
from jianti_domains.ingestion.ports import ExtractionContext, SourcePage
from jianti_domains.ingestion.prompts import SYSTEM_PROMPT, VERIFY_SYSTEM_PROMPT
from jianti_domains.ingestion.schema import ParseResult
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
         "similarity": None}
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
