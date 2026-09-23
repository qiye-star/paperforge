"""T8 验收第 1 条：assemble → 流式解析落库 → 对账三个纯服务函数，只用 Port 的假实现

（`ScriptedModel`/`InMemoryStorage`/`FakeExtractionRepository`/`FakeCropper`）跑通，
不起 FastAPI、不连真实数据库。这是整个重构 risk R1 的验收测试。

## 「整卷一次请求」是这份测试文件里最重要的一条断言

`test_whole_document_single_request_five_pages` 断言 `ScriptedModel.calls` 恒为长度 1——
不管文档有多少页、脚本里有多少道题，`run_extraction_stream` 从头到尾只应该触发一次
`model.stream()` 调用。旧系统的替代方案是逐页调用模型，是这整个 08 阶段要消灭的错误
设计（`docs/rebuild/08` 风险 R1）。
"""

from __future__ import annotations

import json
import time
from collections.abc import Sequence
from dataclasses import replace
from datetime import UTC, datetime
from typing import Any
from uuid import UUID, uuid4

import pytest
from pydantic import SecretStr

from jianti_adapters.models.fake import ScriptedModel
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_core.errors import ConflictError, ExtractionProtocolError, LeaseLostError, PayloadTooLargeError
from jianti_domains.enums import DocumentJobStatus, DocumentStatus, ExtractionRunStatus
from jianti_domains.ingestion import service as service_module
from jianti_domains.ingestion.ports import CompletedRun, ExtractionContext, SourcePage
from jianti_domains.ingestion.prompts import page_label
from jianti_domains.ingestion.retry import MAX_ATTEMPTS
from jianti_domains.ingestion.service import (
    AssembledExtraction,
    ExtractionFailure,
    ExtractionPlan,
    ExtractionState,
    IdempotentReplay,
    assemble_extraction_request,
    reconcile_document,
    run_extraction_stream,
)
from jianti_domains.model_calls import ModelPrices, ModelProfileScope, ModelProtocol, ResolvedModelProfile
from jianti_domains.ports import ModelDelta, ObjectStat
from jianti_domains.storage_keys import Bucket, bucket_for, page_key, parse_key
from tests.unit._extraction_factories import parsed_question, parsed_section
from tests.unit._fake_extraction import FakeCropper, FakeExtractionRepository

# ── 测试专用装置 ──────────────────────────────────────────────────


def _pages(document_id: UUID, count: int) -> tuple[SourcePage, ...]:
    return tuple(
        SourcePage(
            id=uuid4(),
            page_number=n,
            storage_key=page_key(document_id, n, "0" * 64, "jpg"),
            width=800,
            height=1200,
            byte_size=1,
        )
        for n in range(1, count + 1)
    )


async def _seed_pages(
    storage: InMemoryStorage,
    tenant_id: UUID,
    pages: Sequence[SourcePage],
    *,
    data: bytes | None = None,
) -> None:
    for page in pages:
        payload = data if data is not None else (b"\xff\xd8\xff" + bytes(64))
        bucket = bucket_for(parse_key(page.storage_key), tenant_id=tenant_id)
        await storage.put_bytes(page.storage_key, payload, bucket=bucket, content_type="image/jpeg")


def _context(
    *,
    tenant_id: UUID,
    document_id: UUID,
    pages: tuple[SourcePage, ...],
    approved_keys: frozenset[tuple[UUID, str]] = frozenset(),
    allowed_tags: tuple[str, ...] = (),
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
        allowed_tags=allowed_tags,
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


def _meta_event(question_count: int, sections: list[dict[str, Any]]) -> str:
    return json.dumps(
        {"event": "meta", "questionCount": question_count, "sections": sections}, ensure_ascii=False
    )


def _question_event(**question: Any) -> str:
    return json.dumps({"event": "question", "question": question}, ensure_ascii=False)


_DONE_EVENT = '{"event":"done"}'


class _StatLiesStorage(InMemoryStorage):
    """测试专用：`stat()` 对 ``lie_key`` 撒谎报告一个远大于真实内容的 size；

    `get_bytes()` 如果真的针对这个 key 被调用，直接抛 `AssertionError`——用来证明
    `assemble_extraction_request` 严格按照"先 `stat()` 后 `get_bytes()`"的顺序做大小
    校验，不依赖 `get_bytes(max_bytes=...)` 的截断行为兜底（真实 MinIO 实现里
    `effective_length = length if length is not None else max_bytes`，超限请求会被
    静默截断而不是拒绝）。
    """

    def __init__(self, *, lie_key: str, lie_size: int) -> None:
        super().__init__()
        self._lie_key = lie_key
        self._lie_size = lie_size

    async def stat(self, key: str, *, bucket: Bucket) -> ObjectStat | None:
        real = await super().stat(key, bucket=bucket)
        if key == self._lie_key and real is not None:
            return replace(real, size=self._lie_size)
        return real

    async def get_bytes(
        self, key: str, *, bucket: Bucket, max_bytes: int, offset: int = 0, length: int | None = None
    ) -> bytes:
        if key == self._lie_key:
            raise AssertionError("get_bytes 不应该在 stat() 已经判定超限之后还被调用")
        return await super().get_bytes(key, bucket=bucket, max_bytes=max_bytes, offset=offset, length=length)


async def _plan_and_run(
    events: Sequence[str], *, context: ExtractionContext | None = None
) -> ExtractionState:
    """给定一串已经是 JSON 文本的事件，跑完 assemble → run_extraction_stream，

    返回最终状态（或让异常原样传播出去，供调用方用 `pytest.raises` 断言）。
    """
    tenant_id, document_id = uuid4(), uuid4()
    pages = _pages(document_id, 1)
    storage = InMemoryStorage()
    await _seed_pages(storage, tenant_id, pages)
    ctx = context or _context(tenant_id=tenant_id, document_id=document_id, pages=pages)
    repo = FakeExtractionRepository(context=ctx)
    model = ScriptedModel(deltas=[ModelDelta(text=event) for event in events])
    cropper = FakeCropper()

    plan = await assemble_extraction_request(repo=repo, storage=storage, profile=_profile())
    assert isinstance(plan, AssembledExtraction)
    return await run_extraction_stream(plan, model=model, repo=repo, storage=storage, cropper=cropper)


# ── 1: 整卷一次性请求 + 答案页关联 ────────────────────────────────


async def test_whole_document_single_request_five_pages() -> None:
    tenant_id, document_id = uuid4(), uuid4()
    pages = _pages(document_id, 5)
    storage = InMemoryStorage()
    await _seed_pages(storage, tenant_id, pages)
    ctx = _context(tenant_id=tenant_id, document_id=document_id, pages=pages)
    repo = FakeExtractionRepository(context=ctx)

    plan = await assemble_extraction_request(repo=repo, storage=storage, profile=_profile())
    assert isinstance(plan, AssembledExtraction)
    assert len(plan.request.images) == 5
    assert [image.label for image in plan.request.images] == [page_label(n) for n in range(1, 6)]

    # 脚本里题目 1 的 answer 字段在同一个 question 事件里就已经填好——它引用了第 5 页
    # （sourcePages 含 5），证明整卷单请求管道不需要第二次模型调用就能把跨页答案关联
    # 到第 1 题；这正是风险表「整卷请求被改成逐页」要防住的回归。
    events = [
        _meta_event(1, [{"ordinal": 1, "label": "第一部分"}]),
        _question_event(
            sectionLabel="第一部分",
            number="1",
            type="single",
            stem="已知集合 A",
            answer="A",
            analysis="见第 5 页解析，故选 A",
            firstLinePage=1,
            sourcePages=[1, 5],
        ),
        _DONE_EVENT,
    ]
    model = ScriptedModel(deltas=[ModelDelta(text=event) for event in events])
    cropper = FakeCropper()

    state = await run_extraction_stream(plan, model=model, repo=repo, storage=storage, cropper=cropper)

    assert len(model.calls) == 1
    assert state.completed[("第一部分", "1")].answer == "A"
    assert state.completed[("第一部分", "1")].source_pages == (1, 5)


# ── 2/3/4: 大小校验 ──────────────────────────────────────────────


async def test_single_page_over_20mb_raises_payload_too_large_before_any_model_call() -> None:
    tenant_id, document_id = uuid4(), uuid4()
    pages = _pages(document_id, 1)
    storage = InMemoryStorage()
    await _seed_pages(storage, tenant_id, pages, data=b"\x00" * (21 * 1024 * 1024))
    ctx = _context(tenant_id=tenant_id, document_id=document_id, pages=pages)
    repo = FakeExtractionRepository(context=ctx)

    with pytest.raises(PayloadTooLargeError) as exc_info:
        await assemble_extraction_request(repo=repo, storage=storage, profile=_profile())

    assert exc_info.value.retryable is False
    # assemble_extraction_request 的签名里根本没有 model 参数——它在结构上不可能触发
    # 一次模型调用；这里额外构造一个 ScriptedModel 只是确认它从未被用到过。
    assert ScriptedModel().calls == ()


async def test_document_total_over_120mb_raises_even_with_each_page_under_20mb() -> None:
    tenant_id, document_id = uuid4(), uuid4()
    # 7 页 × 18MB = 126MB：每页都在单页 20MB 上限以内，但累计超过整卷 120MB 上限。
    pages = _pages(document_id, 7)
    storage = InMemoryStorage()
    await _seed_pages(storage, tenant_id, pages, data=b"\x00" * (18 * 1024 * 1024))
    ctx = _context(tenant_id=tenant_id, document_id=document_id, pages=pages)
    repo = FakeExtractionRepository(context=ctx)

    with pytest.raises(PayloadTooLargeError) as exc_info:
        await assemble_extraction_request(repo=repo, storage=storage, profile=_profile())

    assert exc_info.value.retryable is False


async def test_size_check_uses_stat_not_get_bytes_truncation() -> None:
    tenant_id, document_id = uuid4(), uuid4()
    pages = _pages(document_id, 1)
    storage = _StatLiesStorage(lie_key=pages[0].storage_key, lie_size=25 * 1024 * 1024)
    # 真实字节很小——如果实现错误地靠 get_bytes(max_bytes=...) 返回值的长度反推是否超限，
    # 这里会拿到一段被截断但"看起来合法"的小字节数组，静默放行而不是拒绝。
    bucket = bucket_for(parse_key(pages[0].storage_key), tenant_id=tenant_id)
    await storage.put_bytes(pages[0].storage_key, b"tiny", bucket=bucket, content_type="image/jpeg")
    ctx = _context(tenant_id=tenant_id, document_id=document_id, pages=pages)
    repo = FakeExtractionRepository(context=ctx)

    # 如果 assemble_extraction_request 违反了"先 stat 后 get_bytes"的顺序，
    # `_StatLiesStorage.get_bytes` 会抛 AssertionError 而不是下面期望的
    # PayloadTooLargeError——pytest.raises(PayloadTooLargeError) 会让那种情况下的
    # AssertionError 原样冒出来，使这条测试失败并暴露真实原因。
    with pytest.raises(PayloadTooLargeError):
        await assemble_extraction_request(repo=repo, storage=storage, profile=_profile())


# ── 5: 幂等 replay ───────────────────────────────────────────────


async def test_idempotent_replay_skips_size_checks_and_writes() -> None:
    tenant_id, document_id = uuid4(), uuid4()
    pages = _pages(document_id, 2)
    storage = InMemoryStorage()
    await _seed_pages(storage, tenant_id, pages)
    ctx = _context(tenant_id=tenant_id, document_id=document_id, pages=pages)
    completed_run = CompletedRun(
        run_id=uuid4(), provider="anthropic-messages", model="claude-test", raw_json=None
    )
    repo = FakeExtractionRepository(context=ctx, completed_run=completed_run)

    plan: ExtractionPlan = await assemble_extraction_request(repo=repo, storage=storage, profile=_profile())

    assert isinstance(plan, IdempotentReplay)
    assert plan.run_id == completed_run.run_id
    assert plan.provider == completed_run.provider
    assert plan.model == completed_run.model
    # 只有两个只读方法被调用过——没有任何写调用（activate_run 等）。
    assert [name for name, _ in repo.calls] == ["load_context", "find_completed_run"]


# ── 6: approved 题目跳过裁剪与落库 ────────────────────────────────


async def test_approved_question_skips_crop_and_persist() -> None:
    tenant_id, document_id = uuid4(), uuid4()
    pages = _pages(document_id, 1)
    storage = InMemoryStorage()
    await _seed_pages(storage, tenant_id, pages)

    section_id = uuid4()
    ctx = _context(
        tenant_id=tenant_id,
        document_id=document_id,
        pages=pages,
        approved_keys=frozenset({(section_id, "3")}),
    )
    repo = FakeExtractionRepository(context=ctx)
    # 让 meta 事件触发的 ensure_sections("第一部分") 复用这个预先选定的 section_id——
    # 只有这样 approved_keys 里的 (section_id, "3") 才会在处理 question 事件时真正命中
    # （FakeExtractionRepository.ensure_sections 内部用 setdefault，预先塞入的值会被保留）。
    repo._section_ids["第一部分"] = section_id

    events = [
        _meta_event(1, [{"ordinal": 1, "label": "第一部分"}]),
        _question_event(
            sectionLabel="第一部分",
            number="3",
            stem="已经审核通过的题",
            answer="B",
            # 带一张图——如果 approved-skip 分支没有生效，FakeCropper 会记到这次调用。
            assets=[
                {
                    "role": "question",
                    "kind": "figure",
                    "label": "图",
                    "page": 1,
                    "bbox": {"x": 10, "y": 10, "width": 20, "height": 20},
                }
            ],
        ),
        _DONE_EVENT,
    ]
    model = ScriptedModel(deltas=[ModelDelta(text=event) for event in events])
    cropper = FakeCropper()

    plan = await assemble_extraction_request(repo=repo, storage=storage, profile=_profile())
    assert isinstance(plan, AssembledExtraction)
    state = await run_extraction_stream(plan, model=model, repo=repo, storage=storage, cropper=cropper)

    assert cropper.calls == []
    assert repo.persisted_questions == []
    assert ("第一部分", "3") in state.completed


# ── 7: 裁剪回滚 ──────────────────────────────────────────────────


async def test_persist_failure_rolls_back_crops_and_excludes_question() -> None:
    tenant_id, document_id = uuid4(), uuid4()
    pages = _pages(document_id, 1)
    storage = InMemoryStorage()
    await _seed_pages(storage, tenant_id, pages)
    ctx = _context(tenant_id=tenant_id, document_id=document_id, pages=pages)
    repo = FakeExtractionRepository(context=ctx, raise_lease_lost_on={"persist_question"})

    events = [
        _meta_event(1, [{"ordinal": 1, "label": "第一部分"}]),
        _question_event(
            sectionLabel="第一部分",
            number="1",
            stem="带图的题",
            answer="A",
            assets=[
                {
                    "role": "question",
                    "kind": "figure",
                    "label": "图",
                    "page": 1,
                    "bbox": {"x": 5, "y": 5, "width": 10, "height": 10},
                }
            ],
        ),
        _DONE_EVENT,
    ]
    model = ScriptedModel(deltas=[ModelDelta(text=event) for event in events])
    cropper = FakeCropper()

    plan = await assemble_extraction_request(repo=repo, storage=storage, profile=_profile())
    assert isinstance(plan, AssembledExtraction)

    with pytest.raises(LeaseLostError):
        await run_extraction_stream(plan, model=model, repo=repo, storage=storage, cropper=cropper)

    assert ("第一部分", "1") not in plan.state.completed
    assert not any("/crops/" in key for _bucket, key in storage.raw_objects())


# ── 8: 事件顺序违约 ──────────────────────────────────────────────


async def test_duplicate_meta_event_raises() -> None:
    events = [
        _meta_event(1, [{"ordinal": 1, "label": "S"}]),
        _meta_event(1, [{"ordinal": 1, "label": "S"}]),
        _question_event(sectionLabel="S", number="1", stem="x"),
        _DONE_EVENT,
    ]
    with pytest.raises(ExtractionProtocolError):
        await _plan_and_run(events)


async def test_question_before_meta_raises() -> None:
    events = [_question_event(sectionLabel="S", number="1", stem="x")]
    with pytest.raises(ExtractionProtocolError):
        await _plan_and_run(events)


async def test_question_after_done_raises() -> None:
    events = [
        _meta_event(2, [{"ordinal": 1, "label": "S"}]),
        _question_event(sectionLabel="S", number="1", stem="x"),
        _DONE_EVENT,
        _question_event(sectionLabel="S", number="2", stem="y"),
    ]
    with pytest.raises(ExtractionProtocolError):
        await _plan_and_run(events)


async def test_duplicate_done_event_raises() -> None:
    events = [
        _meta_event(1, [{"ordinal": 1, "label": "S"}]),
        _question_event(sectionLabel="S", number="1", stem="x"),
        _DONE_EVENT,
        _DONE_EVENT,
    ]
    with pytest.raises(ExtractionProtocolError):
        await _plan_and_run(events)


async def test_duplicate_question_number_within_section_raises() -> None:
    events = [
        _meta_event(2, [{"ordinal": 1, "label": "S"}]),
        _question_event(sectionLabel="S", number="1", stem="x"),
        _question_event(sectionLabel="S", number="1", stem="y"),
        _DONE_EVENT,
    ]
    with pytest.raises(ExtractionProtocolError):
        await _plan_and_run(events)


async def test_question_count_exceeds_declared_total_raises() -> None:
    events = [
        _meta_event(1, [{"ordinal": 1, "label": "S"}]),
        _question_event(sectionLabel="S", number="1", stem="x"),
        _question_event(sectionLabel="S", number="2", stem="y"),
        _DONE_EVENT,
    ]
    with pytest.raises(ExtractionProtocolError):
        await _plan_and_run(events)


# ── 收尾：question_total 为 None 或没收到 done ───────────────────


async def test_reconcile_success_requires_meta_and_done() -> None:
    state = ExtractionState(
        tenant_id=uuid4(),
        document_id=uuid4(),
        run_id=uuid4(),
        attempt=1,
        idempotency_key="k",
        pages=(),
        approved_keys=frozenset(),
        allowed_tags=(),
    )
    repo = FakeExtractionRepository()
    storage = InMemoryStorage()

    with pytest.raises(ExtractionProtocolError):
        await reconcile_document(repo=repo, storage=storage, state=state)


# ── 9-12: reconcile_document ─────────────────────────────────────


async def test_reconcile_document_success_path() -> None:
    section_id = uuid4()
    state = ExtractionState(
        tenant_id=uuid4(),
        document_id=uuid4(),
        run_id=uuid4(),
        attempt=1,
        idempotency_key="k",
        pages=(),
        approved_keys=frozenset(),
        allowed_tags=(),
    )
    state.question_total = 1
    state.received_done = True
    state.sections = (parsed_section(1, "第一部分"),)
    state.section_ids = {"第一部分": section_id}
    state.completed[("第一部分", "1")] = parsed_question(section_label="第一部分", number="1")

    repo = FakeExtractionRepository()
    storage = InMemoryStorage()

    result = await reconcile_document(repo=repo, storage=storage, state=state)

    assert result.decision.document_status is DocumentStatus.REVIEWING
    assert result.decision.job_status is DocumentJobStatus.COMPLETE
    assert result.decision.run_status is ExtractionRunStatus.COMPLETE
    assert result.decision.reset_failure_streak is True
    assert repo.finalized is result.decision
    assert [name for name, _ in repo.calls].count("finalize") == 1


async def test_reconcile_document_failure_retryable_sets_retry_wait(monkeypatch: pytest.MonkeyPatch) -> None:
    fixed_now = datetime(2026, 1, 1, tzinfo=UTC)
    monkeypatch.setattr(service_module, "now", lambda: fixed_now)

    failure = ExtractionFailure(code="model_network_error", message="网络错误", retryable=True, attempt=1)
    repo = FakeExtractionRepository()
    storage = InMemoryStorage()

    result = await reconcile_document(repo=repo, storage=storage, failure=failure)

    assert result.decision.job_status is DocumentJobStatus.RETRY_WAIT
    assert result.decision.run_status is ExtractionRunStatus.RETRY_WAIT
    assert result.decision.document_status is DocumentStatus.EXTRACTING
    assert result.decision.next_attempt_at is not None
    assert result.decision.next_attempt_at > fixed_now
    assert repo.finalized is result.decision


async def test_reconcile_document_failure_exhausted_attempts_fails() -> None:
    failure = ExtractionFailure(
        code="model_network_error", message="网络错误", retryable=True, attempt=MAX_ATTEMPTS
    )
    repo = FakeExtractionRepository()
    storage = InMemoryStorage()

    result = await reconcile_document(repo=repo, storage=storage, failure=failure)

    assert result.decision.job_status is DocumentJobStatus.FAILED
    assert result.decision.run_status is ExtractionRunStatus.FAILED
    # 没有 state（等价于没有任何已完成题目）——本阶段裁决 3 的另一半：无题就整份判 failed。
    assert result.decision.document_status is DocumentStatus.FAILED
    assert result.decision.next_attempt_at is None


async def test_reconcile_document_failure_with_partial_content_keeps_reviewing() -> None:
    state = ExtractionState(
        tenant_id=uuid4(),
        document_id=uuid4(),
        run_id=uuid4(),
        attempt=MAX_ATTEMPTS,
        idempotency_key="k",
        pages=(),
        approved_keys=frozenset(),
        allowed_tags=(),
    )
    state.completed[("第一部分", "1")] = parsed_question(section_label="第一部分", number="1")
    failure = ExtractionFailure(
        code="model_network_error", message="网络错误", retryable=False, attempt=MAX_ATTEMPTS
    )
    repo = FakeExtractionRepository()
    storage = InMemoryStorage()

    result = await reconcile_document(repo=repo, storage=storage, state=state, failure=failure)

    # 本阶段裁决 3：这份文档已经有真实识别出的题目，失败也不能 blanket-fail 整份文档——
    # `documents_failed_unapproves` 触发器会在 documents.status 转 failed 时级联撤销
    # 已经 approved 的题目，那会悄悄毁掉教师之前的审核工作。
    assert result.decision.document_status is DocumentStatus.REVIEWING
    assert result.decision.job_status is DocumentJobStatus.FAILED
    assert result.decision.terminal_error == "网络错误"


async def test_reconcile_document_replay_reads_stored_diagnostics() -> None:
    diagnostics = {"acceptedTotal": 3}
    repo = FakeExtractionRepository(stored_diagnostics=diagnostics)
    storage = InMemoryStorage()

    result = await reconcile_document(repo=repo, storage=storage)

    assert result.diagnostics == diagnostics
    assert result.decision.document_status is DocumentStatus.REVIEWING
    assert result.decision.job_status is DocumentJobStatus.COMPLETE
    # 只读——没有调用 finalize()。
    assert repo.finalized is None
    assert "finalize" not in [name for name, _ in repo.calls]


async def test_reconcile_document_replay_without_prior_completion_raises() -> None:
    repo = FakeExtractionRepository()
    storage = InMemoryStorage()

    with pytest.raises(ConflictError):
        await reconcile_document(repo=repo, storage=storage)


# ── 13: 进度节流 ─────────────────────────────────────────────────


async def test_progress_writes_are_throttled(monkeypatch: pytest.MonkeyPatch) -> None:
    tenant_id, document_id = uuid4(), uuid4()
    pages = _pages(document_id, 1)
    storage = InMemoryStorage()
    await _seed_pages(storage, tenant_id, pages)
    ctx = _context(tenant_id=tenant_id, document_id=document_id, pages=pages)
    repo = FakeExtractionRepository(context=ctx)
    # 50 个空白 delta：谁都不会组成一个完整的顶层 JSON 对象（start 永远不会被置位），
    # 纯粹用来触发 run_extraction_stream 里"每个 delta 都可能写一次进度"的节流判断，
    # 不需要一份完整合法的 meta/question/done 脚本。
    model = ScriptedModel(deltas=[ModelDelta(text=" ") for _ in range(50)])
    cropper = FakeCropper()

    plan = await assemble_extraction_request(repo=repo, storage=storage, profile=_profile())
    assert isinstance(plan, AssembledExtraction)

    # 假时钟：每次调用只推进 0.01 秒——50 个 delta 循环内至多推进 0.5 秒，全部落在同一个
    # 1 秒节流窗口内。用无穷生成器（不是固定 50 个元素）——`time.monotonic()` 是进程里
    # 到处会被读到的全局时钟，asyncio 自身的事件循环调度也可能在测试期间额外读它几次，
    # 一个只有 50 个元素的迭代器会在那些"意料之外"的调用上过早耗尽而抛 StopIteration。
    def _fake_monotonic(_ticks: list[float] = [1_000.0]) -> float:  # noqa: B006 -- 有意复用同一个可变默认值做计数器
        _ticks[0] += 0.01
        return _ticks[0]

    # monkeypatch 全局 `time` 模块的 `monotonic`——`service.py` 内部是 `import time`
    # （不是 `from time import monotonic`），两处引用的是同一个模块对象，patch 这边
    # 立刻对那边生效；直接写 `service_module.time` 会被 mypy strict 的
    # `no_implicit_reexport` 判定成访问一个未显式导出的属性，所以在这里 import 同一个
    # 全局模块，不去穿透 service_module 的命名空间。
    monkeypatch.setattr(time, "monotonic", _fake_monotonic)

    await run_extraction_stream(plan, model=model, repo=repo, storage=storage, cropper=cropper)

    receiving_writes = [
        kwargs
        for name, kwargs in repo.calls
        if name == "write_progress" and kwargs.get("phase") == "receiving"
    ]
    assert len(receiving_writes) == 1
