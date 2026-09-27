"""``jianti_worker.tasks.extraction.extract_document``（arq 任务）端到端，打真实

PostgreSQL + 真实 Redis。docs/rebuild/08，stage 08 T14——这是整个计划里唯一把
Task 3/7/8/10/11/12/13 全部装配在一起真正跑一遍的测试。

## 为什么不能用 db_session/seed

同 ``tests/integration/test_extraction_repository.py`` 顶部的说明：`extract_document`
内部每一步都自己开一个绑定在 ``jianti_core.config.settings.database_url`` 指向的引擎上
的 ``session_scope()``（`claim_job` / `SqlExtractionRepository` 的各个方法 /
`resolve_profile` / `ScopedQuotaRepository`/`ScopedUsageRepository` /
`record_extraction_failure`……），不接受调用方传入的 `Session`。``db_session`` 是绑在
外层事务 + SAVEPOINT 上、测试结束时整体回滚、从不真正 COMMIT 的连接——两者是完全独立的
物理连接，worker 那条连接永远看不到 `db_session` 里尚未提交的行。这里复用
`test_extraction_repository.py` 已经验证过的 ``committed_seed`` 模式：monkeypatch
`settings.database_url` 指向 `pg_dsn` 并清 `get_engine` 缓存,用一条真正 COMMIT 的种子
会话建数据,测试结束后按 tenant_id 精确清理。

## Model/Storage 如何被替换

``_build_model()``/``_run_claimed()``（`jianti_worker/tasks/extraction.py`）分别调用
`jianti_adapters.models.factory.get_model_gateway()`（真实 `HttpModelGateway`,
`@lru_cache(maxsize=1)`）与 `jianti_adapters.storage.factory.get_storage()`（真实
`MinioStorage`,同样 `@lru_cache(maxsize=1)`）——跟 `jianti_api/deps.py::model()`/
`storage()` 完全同一对"生产环境只有一种实现"的工厂。测试用 `monkeypatch` 直接换掉
`jianti_worker.tasks.extraction` 模块里这两个**已经 import 过的名字**（不是原始工厂
函数本身——这是 monkeypatch 一个模块级绑定名字的标准做法,`get_model_gateway`/
`get_storage` 各自的 `@lru_cache` 单例从头到尾都没被真正调用过,不会污染其它测试）。

## 三个场景

1. 领不到租约（没有对应的 `document_jobs` 行）→ 干净返回 `"not_claimable"`,
   零 DB 变更。
2. 完整成功一趟：claim → assemble → stream → reconcile,`documents.status` 落到
   `'reviewing'`。
3. `LeaseLostError`：把 `extraction_lease_seconds` monkeypatch 成 0——`claim_job` 领到
   的租约 `lease_expires_at == claim 那一刻的 now()`,`assert_lease`（`activate_run` 里
   第一条语句）用严格 `>` 比较,真实时钟哪怕只往前走几微秒,下一次 `assert_lease` 就会
   判定"已过期",确定性地在**真正联系模型之前**触发 `LeaseLostError`——不需要第二条
   连接去手动抢租约。
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import Any
from uuid import UUID, uuid4

import pytest
import pytest_asyncio
from pydantic import SecretStr
from sqlalchemy import delete as sa_delete
from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.engine import get_engine
from jianti_adapters.db.models.bank import Question, QuestionTag, Tag
from jianti_adapters.db.models.billing import ModelProfile, TenantQuota, UsageRecord
from jianti_adapters.db.models.ingestion import Document, DocumentJob, DocumentSection, ExtractionRun
from jianti_adapters.db.session import session_scope
from jianti_adapters.models.config import load_model_gateway_config
from jianti_adapters.models.fake import ScriptedModel
from jianti_adapters.models.secret_box import encrypt_secret
from jianti_adapters.queue.progress import ProgressBus
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_core.config import settings as app_settings
from jianti_core.time import now
from jianti_core.types import PLATFORM_TENANT_ID
from jianti_domains.billing.quota import QuotaOnExceed, QuotaPeriod
from jianti_domains.enums import DocumentJobStatus, DocumentStatus, TagSource
from jianti_domains.model_calls import ModelProfileScope, ModelProtocol, TokenUsage, UsagePurpose
from jianti_domains.ports import ModelCallResult, ModelDelta
from jianti_domains.storage_keys import Bucket, bucket_for, page_key, parse_key
from jianti_domains.taxonomy import preset_tags
from jianti_worker.tasks import extraction as extraction_module
from tests.integration._seed import SeedFactory

_ENCRYPTION_SECRET = "T14-integration-test-secret-0123456789"  # noqa: S105 -- not a real credential


# ── committed_seed：真正 COMMIT 的种子数据 + 事后清理（照抄 test_extraction_repository.py）──


@dataclass
class _TrackingSeedFactory(SeedFactory):
    tenant_ids: list[UUID] = field(default_factory=list)

    async def tenant(self, **overrides: Any) -> Any:
        obj = await super().tenant(**overrides)
        self.tenant_ids.append(obj.id)
        return obj


@pytest_asyncio.fixture
async def committed_seed(
    pg_dsn: str, monkeypatch: pytest.MonkeyPatch
) -> AsyncIterator[_TrackingSeedFactory]:
    monkeypatch.setattr(app_settings, "database_url", pg_dsn)
    monkeypatch.setattr(app_settings, "model_key_encryption_secret", SecretStr(_ENCRYPTION_SECRET))
    # 10d：识题之后的学科/标签分类会多一次（或几次）``model.complete()``。本模块其余测试都在断言
    # 识题主调用本身（"整卷只调一次模型"），默认关掉；分类的两条路径由文末两个测试单独打开覆盖。
    monkeypatch.setattr(app_settings, "extraction_classification_enabled", False)
    get_engine.cache_clear()
    load_model_gateway_config.cache_clear()

    session = AsyncSession(get_engine(), expire_on_commit=False)
    factory = _TrackingSeedFactory(session)
    try:
        yield factory
    finally:
        await session.rollback()
        await session.close()
        if factory.tenant_ids:
            async with session_scope() as cleanup:
                ids = factory.tenant_ids
                await cleanup.execute(text("DELETE FROM documents WHERE tenant_id = ANY(:ids)"), {"ids": ids})
                await cleanup.execute(
                    text("DELETE FROM model_profiles WHERE tenant_id = ANY(:ids)"), {"ids": ids}
                )
                # tenant_quotas.tenant_id/usage_records.tenant_id 对 tenants 都是
                # RESTRICT（TenantScoped 默认）——Finding 3（fix round 1）的配额拦截/
                # 用量落库场景会分别往这两张表插行,不先删掉它们,下面的
                # DELETE FROM tenants 会被这两条 FK 挡住。其它测试从不建这两张表的行,
                # 这两条 DELETE 对它们是零行匹配的无害 no-op。
                await cleanup.execute(
                    text("DELETE FROM tenant_quotas WHERE tenant_id = ANY(:ids)"), {"ids": ids}
                )
                await cleanup.execute(
                    text("DELETE FROM usage_records WHERE tenant_id = ANY(:ids)"), {"ids": ids}
                )
                await cleanup.execute(
                    text("DELETE FROM tenant_settings WHERE tenant_id = ANY(:ids)"), {"ids": ids}
                )
                # 10d：分类调用挂的标签是租户级行（tags.tenant_id 对 tenants 是 RESTRICT）。
                await cleanup.execute(text("DELETE FROM tags WHERE tenant_id = ANY(:ids)"), {"ids": ids})
                await cleanup.execute(text("DELETE FROM tenants WHERE id = ANY(:ids)"), {"ids": ids})
        get_engine.cache_clear()
        load_model_gateway_config.cache_clear()


@pytest_asyncio.fixture
async def progress_bus() -> AsyncIterator[ProgressBus]:
    bus = await ProgressBus.create()
    try:
        yield bus
    finally:
        await bus.aclose()


def _ctx(progress: ProgressBus, *, worker_id: str = "w-test") -> dict[str, Any]:
    return {
        "worker_id": worker_id,
        "active": {},
        "running": 0,
        "shutting_down": False,
        "progress": progress,
    }


async def _ready_document(
    committed_seed: _TrackingSeedFactory,
) -> tuple[UUID, UUID, ModelProfile]:
    """建一个可以被立刻领取的场景：租户 + 一份单页文档 + 一条 queued 的

    document_job（绑定一条可用的、已加密 API Key 的 tenant-scope model profile）。
    返回 ``(tenant_id, document_id, profile)``。
    """
    tenant = await committed_seed.tenant()
    document = await committed_seed.document(tenant.id, status=DocumentStatus.EXTRACTING, page_count=1)
    storage_key = page_key(document.id, 1, "0" * 64, "jpg")
    await committed_seed.page(document, 1, storage_key=storage_key)

    ciphertext, iv = encrypt_secret("sk-test-key", load_model_gateway_config())
    profile = ModelProfile(
        tenant_id=tenant.id,
        display_name="T14 集成测试模型",
        provider=ModelProtocol.ANTHROPIC_MESSAGES,
        scope=ModelProfileScope.TENANT,
        base_url="https://example.invalid/v1",
        model="claude-test",
        api_key_ciphertext=ciphertext,
        api_key_iv=iv,
        api_key_mask="sk-••••••••test",
        is_multimodal=True,
        enabled=True,
    )
    committed_seed.session.add(profile)
    await committed_seed.session.flush()

    await committed_seed.document_job(document, status="queued", profile_id=profile.id)
    await committed_seed.session.commit()
    return tenant.id, document.id, profile


@asynccontextmanager
async def _platform_scope_document(
    committed_seed: _TrackingSeedFactory,
) -> AsyncIterator[tuple[UUID, UUID]]:
    """Finding 3（fix round 1）：跟 ``_ready_document`` 一样建一份可以被立刻领取的单页

    文档，但 ``document_jobs.profile_id`` 指向一条 **platform-scope** 的 model profile
    （``visible_profiles()`` 要求 platform-scope 行的 ``tenant_id`` 是
    ``PLATFORM_TENANT_ID`` 本身，不是发起请求的租户——见 ``jianti_adapters.models.
    registry.visible_profiles``）。只有这样 ``MeteredModel.ensure_quota()`` 里
    ``request.profile.scope is not ModelProfileScope.PLATFORM: return`` 这一行短路才不会
    命中，``ScopedQuotaRepository.current()`` 才会被真的调用——这正是 finding 3 描述的
    覆盖缺口。

    这条 platform-scope 的 ``ModelProfile`` 行挂在 ``PLATFORM_TENANT_ID`` 下面，不在
    ``committed_seed`` 按 ``factory.tenant_ids`` 做的清理范围内（那套清理只认发起测试的
    租户自己的 id）——用完必须自己删，否则会污染其它测试对 ``visible_profiles()``
    platform union 的可见集合。
    """
    tenant = await committed_seed.tenant()
    document = await committed_seed.document(tenant.id, status=DocumentStatus.EXTRACTING, page_count=1)
    storage_key = page_key(document.id, 1, "0" * 64, "jpg")
    await committed_seed.page(document, 1, storage_key=storage_key)

    ciphertext, iv = encrypt_secret("sk-platform-test-key", load_model_gateway_config())
    profile = ModelProfile(
        tenant_id=PLATFORM_TENANT_ID,
        display_name="T14 fix round 1 平台模型",
        provider=ModelProtocol.ANTHROPIC_MESSAGES,
        scope=ModelProfileScope.PLATFORM,
        base_url="https://example.invalid/v1",
        model="claude-test",
        api_key_ciphertext=ciphertext,
        api_key_iv=iv,
        api_key_mask="sk-••••••••test",
        is_multimodal=True,
        enabled=True,
    )
    committed_seed.session.add(profile)
    await committed_seed.session.flush()
    profile_id = profile.id

    await committed_seed.document_job(document, status="queued", profile_id=profile_id)
    await committed_seed.session.commit()

    try:
        yield tenant.id, document.id
    finally:
        async with session_scope() as cleanup:
            await cleanup.execute(sa_delete(ModelProfile).where(ModelProfile.id == profile_id))


def _meta_event(question_count: int, sections: list[dict[str, Any]]) -> str:
    return json.dumps(
        {"event": "meta", "questionCount": question_count, "sections": sections}, ensure_ascii=False
    )


def _question_event(**question: Any) -> str:
    return json.dumps({"event": "question", "question": question}, ensure_ascii=False)


_DONE_EVENT = '{"event":"done"}'


def _happy_path_deltas() -> list[ModelDelta]:
    events = [
        _meta_event(1, [{"ordinal": 1, "label": "第一部分"}]),
        _question_event(
            sectionLabel="第一部分",
            number="1",
            type="single",
            stem="已知集合 A",
            answer="A",
            analysis="解析",
            firstLinePage=1,
            sourcePages=[1],
        ),
        _DONE_EVENT,
    ]
    return [ModelDelta(text=event) for event in events]


def _happy_path_deltas_with_final_usage_frame() -> list[ModelDelta]:
    """Finding 3（fix round 1）：``_happy_path_deltas()`` 的每一帧都只带

    ``text``——那是识题协议自己的 meta/question/done JSON 事件，跟 ``ModelPort`` 传输层
    的"这是最后一帧、usage 已经归一化挂好"完全是两回事（见 `ModelDelta` 的 docstring）。
    `MeteredModel._stream_impl` 只在 `delta.done is True` 时才调用
    `record_usage_safe()`——`_happy_path_deltas()` 从来没有一帧 `done=True`，
    `ScopedUsageRepository.insert()` 因此从未被真正触发过，这正是 finding 3 描述的
    第二个覆盖缺口。这里在原有事件序列末尾追加一帧纯粹的传输层终帧（`text=None`，
    `run_extraction_stream` 的 `if not delta.text: continue` 会跳过它，不影响协议解析），
    带上非空 usage，让 `record_usage_safe()` 真的执行一次 `insert()`。
    """
    final_frame = ModelDelta(done=True, usage=TokenUsage(input_tokens=120, output_tokens=45))
    return [*_happy_path_deltas(), final_frame]


def _install_fakes(
    monkeypatch: pytest.MonkeyPatch, *, model: ScriptedModel, storage: InMemoryStorage
) -> None:
    """把 ``jianti_worker.tasks.extraction`` 里已经 import 过的

    ``get_model_gateway``/``get_storage`` 两个名字换成测试替身——两个都是
    ``@lru_cache(maxsize=1)`` 的工厂函数，真实版本从未被调用过。
    """
    monkeypatch.setattr(extraction_module, "get_model_gateway", lambda: model)
    monkeypatch.setattr(extraction_module, "get_storage", lambda: storage)


async def _seed_page_bytes(storage: InMemoryStorage, *, tenant_id: UUID, storage_key: str) -> None:
    bucket = bucket_for(parse_key(storage_key), tenant_id=tenant_id)
    # 这次测试脚本里的题目不带任何 images，PillowCropper.crop() 从未被调用——页图字节
    # 只需要能通过 stat()/get_bytes() 的存在性与大小校验，不需要是一张真正可解码的图片
    # （同 tests/unit/test_extraction_service.py::_seed_pages 的做法）。
    await storage.put_bytes(
        storage_key, b"\xff\xd8\xff" + bytes(64), bucket=bucket, content_type="image/jpeg"
    )


# ── 1：领不到租约 → 干净返回，零 DB 变更 ──────────────────────────────


async def test_not_claimable_returns_cleanly_with_zero_mutation(
    committed_seed: _TrackingSeedFactory, progress_bus: ProgressBus
) -> None:
    # 不建任何 document_jobs 行——claim_job 的咨询锁子查询查不到行时返回 NULL、
    # 不加锁，后续 UPDATE 自然 0 行匹配，等价于"领不到"。
    doc_id = uuid4()
    ctx = _ctx(progress_bus)

    outcome = await extraction_module.extract_document(ctx, str(doc_id))

    assert outcome == "not_claimable"
    assert ctx["active"] == {}
    async with session_scope() as session:
        count = (
            await session.execute(select(DocumentJob).where(DocumentJob.document_id == doc_id))
        ).first()
    assert count is None


# ── 2：完整成功一趟 ────────────────────────────────────────────────


async def test_full_success_leaves_document_reviewing(
    committed_seed: _TrackingSeedFactory, progress_bus: ProgressBus, monkeypatch: pytest.MonkeyPatch
) -> None:
    tenant_id, document_id, _profile = await _ready_document(committed_seed)

    storage = InMemoryStorage()
    storage_key = page_key(document_id, 1, "0" * 64, "jpg")
    await _seed_page_bytes(storage, tenant_id=tenant_id, storage_key=storage_key)
    model = ScriptedModel(deltas=_happy_path_deltas())
    _install_fakes(monkeypatch, model=model, storage=storage)

    ctx = _ctx(progress_bus)
    outcome = await extraction_module.extract_document(ctx, str(document_id))

    assert outcome == DocumentJobStatus.COMPLETE.value
    assert ctx["active"] == {}
    # 整卷一次请求——不管题目/页数多少，只应该有一次 model.stream() 调用。
    assert len(model.calls) == 1

    async with session_scope() as session:
        document_status = (
            await session.execute(select(Document.status).where(Document.id == document_id))
        ).scalar_one()
        job_row = (
            await session.execute(select(DocumentJob).where(DocumentJob.document_id == document_id))
        ).scalar_one()

    assert document_status == DocumentStatus.REVIEWING
    assert job_row.status == DocumentJobStatus.COMPLETE
    assert job_row.lease_owner is None
    assert job_row.lease_expires_at is None


# ── 3：LeaseLostError → 一个字节都不写 ────────────────────────────────


async def test_lease_lost_mid_flow_writes_nothing_further(
    committed_seed: _TrackingSeedFactory, progress_bus: ProgressBus, monkeypatch: pytest.MonkeyPatch
) -> None:
    tenant_id, document_id, _profile = await _ready_document(committed_seed)

    storage = InMemoryStorage()
    storage_key = page_key(document_id, 1, "0" * 64, "jpg")
    await _seed_page_bytes(storage, tenant_id=tenant_id, storage_key=storage_key)
    model = ScriptedModel(deltas=_happy_path_deltas())
    _install_fakes(monkeypatch, model=model, storage=storage)

    # 见模块 docstring 场景 3：把租约长度压到 0 秒——claim_job 领到的
    # lease_expires_at 等于 claim 那一刻的 now()，真实时钟只要往前走一点点，
    # activate_run() 里的第一条语句 assert_lease（严格 `>` 比较）就会判定"已过期"，
    # 确定性地在真正调用模型之前触发 LeaseLostError。
    monkeypatch.setattr(app_settings, "extraction_lease_seconds", 0)

    ctx = _ctx(progress_bus, worker_id="w-lease-lost")
    outcome = await extraction_module.extract_document(ctx, str(document_id))

    assert outcome == "lease_lost"
    assert ctx["active"] == {}
    # 从未真正联系过模型——LeaseLostError 发生在 assemble_extraction_request 内部，
    # model.stream() 根本没有机会被调用。
    assert model.calls == ()

    async with session_scope() as session:
        job_row = (
            await session.execute(select(DocumentJob).where(DocumentJob.document_id == document_id))
        ).scalar_one()
        run_count = (
            await session.execute(select(ExtractionRun).where(ExtractionRun.document_id == document_id))
        ).all()

    # claim_job 本身（领取那一步）已经发生，是这次调用允许的唯一写入：status 翻成
    # processing、attempt 从 0 涨到 1、租约字段落库、lease_owner 仍然是这次调用自己的
    # worker_id——除此之外，reconcile_document/finalize 从未被调用，document_jobs 不会
    # 再有第二次写，extraction_runs 也不会有任何一行被 activate_run() 真正插入。
    assert job_row.status == DocumentJobStatus.PROCESSING
    assert job_row.attempt == 1
    assert job_row.lease_owner == "w-lease-lost"
    assert len(run_count) == 0


# ── 4/5：Finding 3（fix round 1）—— ScopedQuotaRepository/ScopedUsageRepository 的
# 零运行时覆盖缺口。前 3 条测试全部绑定 TENANT-scope profile，`ensure_quota` 第一行
# `if request.profile.scope is not ModelProfileScope.PLATFORM: return` 短路，
# `ScopedQuotaRepository.current()` 从未被调用；`_happy_path_deltas()` 也从来没有一帧
# `done=True`，`ScopedUsageRepository.insert()` 同样从未被调用——这两个 T14 自己新增的
# 类因此是全仓库唯一一处「写了但没有任何一次真实调用」的代码。


async def test_platform_scope_profile_records_usage_via_scoped_usage_repository(
    committed_seed: _TrackingSeedFactory, progress_bus: ProgressBus, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Finding 3 的最低要求：PLATFORM-scope profile（真正跑一次 `ensure_quota()` 里

    `ScopedQuotaRepository.current()` 那次查询，即便没有配额行、查完立刻放行）+ 一帧
    `done=True` 的传输层终帧（真正触发 `ScopedUsageRepository.insert()`），断言
    `usage_records` 表里真的多出一行——不是只看 `outcome`/`model.calls` 这类间接信号。
    """
    async with _platform_scope_document(committed_seed) as (tenant_id, document_id):
        storage = InMemoryStorage()
        storage_key = page_key(document_id, 1, "0" * 64, "jpg")
        await _seed_page_bytes(storage, tenant_id=tenant_id, storage_key=storage_key)
        model = ScriptedModel(deltas=_happy_path_deltas_with_final_usage_frame())
        _install_fakes(monkeypatch, model=model, storage=storage)

        ctx = _ctx(progress_bus)
        outcome = await extraction_module.extract_document(ctx, str(document_id))

        assert outcome == DocumentJobStatus.COMPLETE.value
        assert ctx["active"] == {}
        assert len(model.calls) == 1

        async with session_scope() as session:
            document_status = (
                await session.execute(select(Document.status).where(Document.id == document_id))
            ).scalar_one()
            usage_row = (
                await session.execute(
                    select(UsageRecord).where(
                        UsageRecord.tenant_id == tenant_id, UsageRecord.document_id == document_id
                    )
                )
            ).scalar_one()

        assert document_status == DocumentStatus.REVIEWING
        # ScopedUsageRepository.insert() 真的走了一遍 SqlUsageRepository.insert() 的
        # 完整落库路径——scope/purpose/token 数都是从 request/delta 原样传下来的，不是
        # 这条测试自己伪造的默认值。
        assert usage_row.scope is ModelProfileScope.PLATFORM
        assert usage_row.input_tokens == 120
        assert usage_row.output_tokens == 45


async def test_platform_scope_profile_with_tight_quota_blocks_before_the_model_and_writes_no_usage(
    committed_seed: _TrackingSeedFactory, progress_bus: ProgressBus, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Finding 3 的加分场景：不只是"技术上被调用了一次"，而是证明
    `ScopedQuotaRepository.current()` 读到的配额行真的驱动了拦截——把 `max_pages` 压到
    0，`ensure_quota()` 必须在联系模型之前就抛 `QuotaExceededError`，`extract_document`
    把它当一次普通的 `JiantiError` 走 `_report_failure` 对账成 failed，且没有任何一行
    `usage_records` 被写入（配额拦截发生在 `record_usage_safe` 之前）。
    """
    async with _platform_scope_document(committed_seed) as (tenant_id, document_id):
        async with session_scope() as session:
            session.add(
                TenantQuota(
                    tenant_id=tenant_id,
                    period=QuotaPeriod.MONTH,
                    max_pages=0,
                    max_input_tokens=None,
                    max_output_tokens=None,
                    max_variations=None,
                    reset_at=now(),
                    on_exceed=QuotaOnExceed.BLOCK,
                )
            )
            await session.commit()

        storage = InMemoryStorage()
        storage_key = page_key(document_id, 1, "0" * 64, "jpg")
        await _seed_page_bytes(storage, tenant_id=tenant_id, storage_key=storage_key)
        # 一调用模型就该被配额拦截挡在前面——不该被真的调用一次。
        model = ScriptedModel(deltas=_happy_path_deltas_with_final_usage_frame())
        _install_fakes(monkeypatch, model=model, storage=storage)

        ctx = _ctx(progress_bus)
        outcome = await extraction_module.extract_document(ctx, str(document_id))

        assert outcome == DocumentJobStatus.FAILED.value
        assert ctx["active"] == {}
        assert model.calls == ()

        async with session_scope() as session:
            document_status = (
                await session.execute(select(Document.status).where(Document.id == document_id))
            ).scalar_one()
            run_row = (
                await session.execute(
                    select(ExtractionRun).where(
                        ExtractionRun.document_id == document_id, ExtractionRun.page_number == 1
                    )
                )
            ).scalar_one()
            usage_count = (
                await session.execute(
                    select(func.count())
                    .select_from(UsageRecord)
                    .where(UsageRecord.tenant_id == tenant_id, UsageRecord.document_id == document_id)
                )
            ).scalar_one()

        assert document_status == DocumentStatus.FAILED
        assert run_row.error_code == "quota_exceeded"
        assert usage_count == 0


# ── 6/7：终审复核 Important 2 —— 非 JiantiError 的异常必须被记账，ctx["active"] 必须被清 ──


class _ExplodingStorage(InMemoryStorage):
    """``get_bytes()`` 抛一个**裸** ``OSError``——不是 ``JiantiError`` 家族的任何成员。

    真实世界里对应的是 ``PillowCropper.crop`` 没有包装的 ``PIL.UnidentifiedImageError``
    （也是 ``OSError`` 的子类）、或者流跑到一半撞上的 ``asyncpg.OperationalError``。
    选 ``get_bytes`` 这个注入点是因为它落在 ``assemble_extraction_request`` 里、
    ``activate_run()`` 之前，``state`` 因此是 ``None``——正好也覆盖到
    ``_report_failure(state=None)`` 这条分支。
    """

    async def get_bytes(
        self, key: str, *, bucket: Bucket, max_bytes: int, offset: int = 0, length: int | None = None
    ) -> bytes:
        raise OSError("simulated unwrapped storage failure")


async def test_unexpected_non_jianti_exception_is_reported_not_swallowed(
    committed_seed: _TrackingSeedFactory, progress_bus: ProgressBus, monkeypatch: pytest.MonkeyPatch
) -> None:
    """终审复核 Important 2：一个不在 {LeaseLostError, JiantiError, CancelledError} 里的

    异常，此前会整个逃出 ``extract_document``——不走 ``_report_failure``（熔断计数不涨、
    ``document_jobs`` 不落真实错因），任务卡在 ``processing`` 直到 90 秒租约自然过期，
    最后由回收器写下一句 ``"工作进程中断，等待自动恢复"``，把一个真实的 bug 伪装成一次
    进程中断。现在它必须被包成 ``WorkerInternalError``（可重试）走同一条对账路径。
    """
    tenant_id, document_id, _profile = await _ready_document(committed_seed)

    storage = _ExplodingStorage()
    storage_key = page_key(document_id, 1, "0" * 64, "jpg")
    await _seed_page_bytes(storage, tenant_id=tenant_id, storage_key=storage_key)
    model = ScriptedModel(deltas=_happy_path_deltas())
    _install_fakes(monkeypatch, model=model, storage=storage)

    ctx = _ctx(progress_bus, worker_id="w-boom")
    outcome = await extraction_module.extract_document(ctx, str(document_id))

    # 可重试 + 第一次尝试 → retry_wait，不是 failed，也不是一个逃逸的异常。
    assert outcome == DocumentJobStatus.RETRY_WAIT.value
    # (b) ctx["active"] 不再残留这个条目。
    assert ctx["active"] == {}
    # 崩在联系模型之前——不该白花一次模型调用的钱。
    assert model.calls == ()

    async with session_scope() as session:
        job_row = (
            await session.execute(select(DocumentJob).where(DocumentJob.document_id == document_id))
        ).scalar_one()
        streak = (
            await session.execute(
                text("SELECT extraction_failure_streak FROM tenant_settings WHERE tenant_id = :id"),
                {"id": str(tenant_id)},
            )
        ).scalar_one()

    # (a) 失败路径真的跑了：document_jobs 落到 retry_wait、带着真实错因与下次重试时间，
    # 租约被释放（不是干等 90 秒过期），熔断计数也真的涨了一格。
    assert job_row.status == DocumentJobStatus.RETRY_WAIT
    assert job_row.next_attempt_at is not None
    assert job_row.lease_owner is None
    assert job_row.lease_expires_at is None
    assert job_row.last_error is not None
    # 错因必须指向真实的异常类型，而不是一句通用的"工作进程中断"。
    assert "OSError" in job_row.last_error
    assert "工作进程中断" not in job_row.last_error
    # record_extraction_failure 真的记了一次——熔断累计不再对这类失败视而不见。
    assert streak == 1


async def test_active_lease_entry_is_released_even_if_the_failure_path_itself_explodes(
    committed_seed: _TrackingSeedFactory, progress_bus: ProgressBus, monkeypatch: pytest.MonkeyPatch
) -> None:
    """``ctx["active"]`` 的清理必须是 ``finally``，不是"把每一种异常都列全"。

    上一条测试里异常已经被 ``_run_claimed`` 自己的兜底 except 接住了，所以走的是正常
    返回路径；这一条直接让 ``_run_claimed`` 整个抛出去（模拟兜底分支自己也失败——比如
    ``_report_failure`` 里的那次 ``session_scope()`` 撞上数据库不可用），证明条目依然
    会被清掉。CancelledError 是唯一的例外（留给 ``on_shutdown``），由
    ``tests/unit/test_worker_settings.py`` 一侧的所有权规则与 lifecycle 模块 docstring
    共同约束，不在这里重复。
    """
    _tenant_id, document_id, _profile = await _ready_document(committed_seed)

    async def _boom(**_kwargs: Any) -> str:
        raise RuntimeError("simulated failure inside the failure path")

    monkeypatch.setattr(extraction_module, "_run_claimed", _boom)

    ctx = _ctx(progress_bus, worker_id="w-finally")
    with pytest.raises(RuntimeError, match="simulated failure inside the failure path"):
        await extraction_module.extract_document(ctx, str(document_id))

    assert ctx["active"] == {}
    # 进程内并发计数器同样必须归零（它本来就有 finally，这里顺手钉住）。
    assert ctx["running"] == 0


# ── 10d：识题之后的学科判定 + 标签分类（决策 27）───────────────────────


def _json_result(payload: object) -> ModelCallResult:
    return ModelCallResult(
        text=json.dumps(payload, ensure_ascii=False), usage=TokenUsage(), profile_id=uuid4(), model="m"
    )


async def test_classification_runs_after_the_stream_and_its_results_are_visible_at_done(
    committed_seed: _TrackingSeedFactory, progress_bus: ProgressBus, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(app_settings, "extraction_classification_enabled", True)
    tenant_id, document_id, _profile = await _ready_document(committed_seed)
    storage = InMemoryStorage()
    key = page_key(document_id, 1, "0" * 64, "jpg")
    await _seed_page_bytes(storage, tenant_id=tenant_id, storage_key=key)
    model = ScriptedModel(
        deltas=_happy_path_deltas(),
        results=[
            _json_result({"sections": [{"ordinal": 1, "subject": "数学"}]}),
            _json_result(
                {"questions": [{"id": "q1", "tags": [{"tag": 1, "confidence": 0.9, "reason": "集合"}]}]}
            ),
        ],
    )
    _install_fakes(monkeypatch, model=model, storage=storage)

    outcome = await extraction_module.extract_document(_ctx(progress_bus), str(document_id))

    assert outcome == DocumentJobStatus.COMPLETE.value
    assert [call.meter.purpose for call in model.calls] == [
        UsagePurpose.PAGE_EXTRACTION,
        UsagePurpose.TAGGING,
        UsagePurpose.TAGGING,
    ]
    async with session_scope() as session:
        subject = (
            await session.execute(
                select(DocumentSection.subject).where(DocumentSection.document_id == document_id)
            )
        ).scalar_one()
        tags = (
            await session.execute(
                select(Tag.name, QuestionTag.source)
                .join(QuestionTag, QuestionTag.tag_id == Tag.id)
                .join(Question, Question.id == QuestionTag.question_id)
                .where(Question.document_id == document_id)
            )
        ).all()
    assert subject == "数学"
    assert [(row.name, row.source) for row in tags] == [(preset_tags("数学", "middle")[0], TagSource.AI)]


async def test_classification_failure_never_fails_the_extraction(
    committed_seed: _TrackingSeedFactory, progress_bus: ProgressBus, monkeypatch: pytest.MonkeyPatch
) -> None:
    """分类调用抛错（这里：ScriptedModel 没配 complete 结果）只记日志，识题照样 complete。"""
    monkeypatch.setattr(app_settings, "extraction_classification_enabled", True)
    tenant_id, document_id, _profile = await _ready_document(committed_seed)
    storage = InMemoryStorage()
    key = page_key(document_id, 1, "0" * 64, "jpg")
    await _seed_page_bytes(storage, tenant_id=tenant_id, storage_key=key)
    model = ScriptedModel(deltas=_happy_path_deltas())
    _install_fakes(monkeypatch, model=model, storage=storage)

    outcome = await extraction_module.extract_document(_ctx(progress_bus), str(document_id))

    assert outcome == DocumentJobStatus.COMPLETE.value
    assert len(model.calls) == 2
    async with session_scope() as session:
        job_status = (
            await session.execute(select(DocumentJob.status).where(DocumentJob.document_id == document_id))
        ).scalar_one()
    assert job_status == DocumentJobStatus.COMPLETE

