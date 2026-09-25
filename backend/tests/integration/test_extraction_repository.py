"""``SqlExtractionRepository``（stage 08 T12）打真实 PostgreSQL。

## 为什么不能直接用 ``db_session``/``seed``

``SqlExtractionRepository`` 的每个方法都是独立事务：自己 ``session_scope()`` 开一条
**全新的、绑定在 ``jianti_core.config.settings.database_url`` 指向的引擎上**的连接，
不接受调用方传入的 ``Session``（见 ``jianti_domains.ingestion.ports`` 模块 docstring
「领域层永远拿不到 Session」一节）。``db_session`` 则是绑在外层事务 + SAVEPOINT 上、
测试结束时整体回滚、从不真正 COMMIT 的连接（见 conftest.py）——两者是完全独立的物理
连接，Postgres 的 MVCC 隔离意味着仓储那条连接永远看不到 ``db_session`` 里尚未提交的行。

这条限制已经在 07 阶段出现过一次：``SqlUsageRepository.insert()`` 同样自己开
``session_scope()``，``tests/integration/test_quota_enforcement.py::
test_connection_test_purpose_bypasses_quota_and_writes_usage`` 的写法是本文件的直接
先例——``monkeypatch.setattr(settings, "database_url", pg_dsn); get_engine.cache_clear()``
让仓储的独立连接指向与 ``pg_dsn`` 相同的库，再用一条**真正 COMMIT** 的种子会话
（``committed_seed`` fixture，下面定义）建数据、事后按 tenant_id 精确清理。
"""

from __future__ import annotations

import asyncio
from collections import defaultdict
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from datetime import timedelta
from decimal import Decimal
from typing import Any
from uuid import UUID, uuid4

import pytest
import pytest_asyncio
from sqlalchemy import select, text, update
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession

from jianti_adapters.db.engine import get_engine
from jianti_adapters.db.models.bank import Question, QuestionAsset, QuestionTag, Tag
from jianti_adapters.db.models.billing import TenantSettings
from jianti_adapters.db.models.ingestion import Document, DocumentJob, DocumentSection, ExtractionRun, Page
from jianti_adapters.db.session import session_scope
from jianti_adapters.ingestion.repository import (
    ProgressPublisher,
    SqlExtractionRepository,
    enqueue_document_extraction,
)
from jianti_adapters.queue.events import ProgressEvent, queue_channel
from jianti_adapters.queue.progress import ProgressBus
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_core.config import settings as app_settings
from jianti_core.errors import LeaseLostError
from jianti_core.time import now
from jianti_domains.enums import (
    AnswerStatus,
    AssetKind,
    AssetRole,
    AssetSource,
    ContentKind,
    DocumentJobStatus,
    DocumentStatus,
    ExtractionAgreement,
    ExtractionRunStatus,
    QuestionStatus,
    QuestionType,
)
from jianti_domains.ingestion.integrity import review_ready
from jianti_domains.ingestion.ports import (
    AssetDraft,
    ExtractionRepositoryPort,
    QuestionDraft,
    TerminalDecision,
)
from jianti_domains.ingestion.schema import ParsedDocumentMeta, ParsedSection
from jianti_domains.ingestion.service import reconcile_document
from tests.integration._seed import Bundle, SeedFactory

# 静态一致性检查（mypy 可验证）：SqlExtractionRepository 必须原样满足
# ExtractionRepositoryPort 的全部 15 个方法、逐一签名匹配——照抄 Task 7
# tests/unit/test_ingestion_port_conformance.py 的写法。
_port_check: ExtractionRepositoryPort = SqlExtractionRepository(
    tenant_id=uuid4(), document_id=uuid4(), lease_owner=None
)


async def test_activate_run_without_a_lease_owner_raises_before_touching_the_database() -> None:
    """终审复核 new minor D：``activate_run`` 无条件写 ``status='running'`` +
    非空 ``lease_expires_at``，所以 ``lease_owner`` 也必须非空——否则会撞迁移 0005 的
    ``ck_extraction_runs_running_has_lease``。今天不可达（唯一调用方永远带着真实租约），
    这条守卫是给 08b 的第二条解析路径准备的：先大声报出"这个方法要求持有租约"，而不是
    让一句晦涩的 Postgres CHECK 违约成为第一个信号。守卫在任何 DB 访问之前就触发，
    所以这条测试其实不需要数据库。
    """
    repo = SqlExtractionRepository(tenant_id=uuid4(), document_id=uuid4(), lease_owner=None)

    with pytest.raises(ValueError, match="activate_run"):
        await repo.activate_run(
            idempotency_key="k",
            page_id=None,
            page_number=1,
            profile_id=uuid4(),
            provider="anthropic-messages",
            model="claude-test",
        )


# ── committed_seed：真正 COMMIT 的种子数据 + 事后清理 ────────────────


@dataclass
class _TrackingSeedFactory(SeedFactory):
    """``SeedFactory`` 的薄包装——记下每次 ``tenant()`` 建出的 id，供 fixture 收尾清理。"""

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
    get_engine.cache_clear()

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
                # tags 是租户级实体（不挂在某一份 document 下），documents 级联删除不会
                # 带走它——tags.tenant_id 对 tenants 是 RESTRICT（TenantScoped 默认），
                # 不先删这一张表，下面的 DELETE FROM tenants 会被这条 FK 挡住。
                await cleanup.execute(text("DELETE FROM tags WHERE tenant_id = ANY(:ids)"), {"ids": ids})
                await cleanup.execute(
                    text("DELETE FROM tenant_settings WHERE tenant_id = ANY(:ids)"), {"ids": ids}
                )
                await cleanup.execute(text("DELETE FROM tenants WHERE id = ANY(:ids)"), {"ids": ids})
        get_engine.cache_clear()


async def _bundle(committed_seed: _TrackingSeedFactory, **document_overrides: Any) -> Bundle:
    tenant = await committed_seed.tenant()
    document = await committed_seed.document(tenant.id, **document_overrides)
    section = await committed_seed.section(document)
    page = await committed_seed.page(document, 1)
    await committed_seed.session.commit()
    return Bundle(tenant=tenant, document=document, section=section, page=page)


class _RecordingProgress:
    """``ProgressPublisher`` 的假实现，记录每次 publish 调用——用于断言

    "事务回滚时一次都没发过"。
    """

    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []

    async def publish(
        self,
        *,
        tenant_id: UUID,
        document_id: UUID,
        phase: str | None = None,
        message: str | None = None,
        **extra: Any,
    ) -> None:
        self.calls.append(
            {"tenant_id": tenant_id, "document_id": document_id, "phase": phase, "message": message, **extra}
        )


def _draft(
    *,
    section_id: UUID,
    number: str,
    stem: str = "新题干（来自本次识别）",
    assets: tuple[AssetDraft, ...] = (),
) -> QuestionDraft:
    return QuestionDraft(
        section_id=section_id,
        number=number,
        type=QuestionType.SINGLE,
        stem=stem,
        options=({"key": "A", "content": "选项 A"}, {"key": "B", "content": "选项 B"}),
        answer="B",
        analysis="新解析（来自本次识别）",
        answer_status=AnswerStatus.PRESENT,
        page_number=1,
        bbox={},
        status=QuestionStatus.PENDING,
        needs_human_review=True,
        confidence=0.75,
        score=Decimal("5"),
        tags=("新标签",),
        assets=assets,
        vision_variant_payload={"raw": "vision-output"},
        agreement=ExtractionAgreement.VISION_SINGLE,
    )


def _repo(
    bundle: Bundle, *, lease_owner: str | None = None, progress: ProgressPublisher | None = None
) -> SqlExtractionRepository:
    return SqlExtractionRepository(
        tenant_id=bundle.tenant.id, document_id=bundle.document.id, lease_owner=lease_owner, progress=progress
    )


async def _question_row(session: AsyncSession, document_id: UUID) -> Any:
    return (
        await session.execute(select(Question).where(Question.document_id == document_id))
    ).scalar_one()


# ── 1/2：approved 题目的内容与 assets/tags 不被覆盖 ──────────────────


async def test_approved_question_text_is_never_overwritten(committed_seed: _TrackingSeedFactory) -> None:
    bundle = await _bundle(committed_seed)
    approved = await committed_seed.question(
        bundle.document,
        bundle.section,
        "1",
        status="approved",
        stem="原始题干（教师已审核）",
        answer="A",
        analysis="原始解析（教师已审核）",
    )
    await committed_seed.session.commit()

    repo = _repo(bundle)
    draft = _draft(section_id=bundle.section.id, number="1", stem="模型这次给出的不同题干")

    result = await repo.persist_question(draft, completed=[{"section": "default", "number": "1"}])

    assert result.skipped_because_approved is True
    assert result.question_id == approved.id

    row = await _question_row(committed_seed.session, bundle.document.id)
    assert row.stem == "原始题干（教师已审核）"
    assert row.answer == "A"
    assert row.analysis == "原始解析（教师已审核）"
    assert row.status == QuestionStatus.APPROVED


async def test_approved_question_assets_and_tags_are_not_rebuilt(
    committed_seed: _TrackingSeedFactory,
) -> None:
    bundle = await _bundle(committed_seed)
    approved = await committed_seed.question(bundle.document, bundle.section, "1", status="approved")
    asset_1 = await committed_seed.question_asset(
        approved, crop_key="documents/x/crops/q/aaaa.jpg", position=0
    )
    asset_2 = await committed_seed.question_asset(
        approved, crop_key="documents/x/crops/q/bbbb.jpg", position=1
    )
    old_tag = Tag(tenant_id=bundle.tenant.id, name="旧标签")
    committed_seed.session.add(old_tag)
    await committed_seed.session.flush()
    committed_seed.session.add(
        QuestionTag(tenant_id=bundle.tenant.id, question_id=approved.id, tag_id=old_tag.id)
    )
    await committed_seed.session.commit()

    repo = _repo(bundle)
    new_asset = AssetDraft(
        asset_id=uuid4(),
        page_id=bundle.page.id,
        kind=AssetKind.FIGURE,
        role=AssetRole.QUESTION,
        option_key=None,
        label="题图",
        source_key=None,
        crop_key="documents/x/crops/q/cccc.jpg",
        source=AssetSource.RENDERED_CROP,
        native_width=100,
        native_height=100,
        bbox={"x": 0.0, "y": 0.0, "width": 10.0, "height": 10.0},
        position=0,
    )
    draft = _draft(section_id=bundle.section.id, number="1", assets=(new_asset,))

    await repo.persist_question(draft, completed=[{"section": "default", "number": "1"}])

    asset_rows = (
        await committed_seed.session.execute(
            select(QuestionAsset)
            .where(QuestionAsset.question_id == approved.id)
            .order_by(QuestionAsset.position)
        )
    ).scalars().all()
    assert [a.crop_key for a in asset_rows] == [asset_1.crop_key, asset_2.crop_key]

    tag_rows = (
        await committed_seed.session.execute(
            select(Tag.name)
            .join(QuestionTag, QuestionTag.tag_id == Tag.id)
            .where(QuestionTag.question_id == approved.id)
        )
    ).scalars().all()
    assert list(tag_rows) == ["旧标签"]


# ── 3/4：finish_run 的 stale-delete 分支 ─────────────────────────────


async def test_finish_run_keeps_approved_questions_out_of_the_stale_delete(
    committed_seed: _TrackingSeedFactory,
) -> None:
    bundle = await _bundle(committed_seed)
    approved = await committed_seed.question(bundle.document, bundle.section, "1", status="approved")
    pending = await committed_seed.question(bundle.document, bundle.section, "2", status="pending")
    await committed_seed.session.commit()

    repo = _repo(bundle)
    # keep 里只有一个完全不相关的题号——既不含 approved 的 "1"，也不含 pending 的 "2"。
    dropped = await repo.finish_run(
        raw_json={"pipelineVersion": "test"}, keep=[(bundle.section.id, "999")], meta=ParsedDocumentMeta()
    )

    remaining_ids = set(
        (
            await committed_seed.session.execute(
                select(Question.id).where(Question.document_id == bundle.document.id)
            )
        )
        .scalars()
        .all()
    )
    assert approved.id in remaining_ids
    assert pending.id not in remaining_ids
    assert dropped == []  # pending 题目本身没有任何 asset


async def test_finish_run_with_empty_keep_deletes_only_non_approved(
    committed_seed: _TrackingSeedFactory,
) -> None:
    bundle = await _bundle(committed_seed)
    approved = await committed_seed.question(bundle.document, bundle.section, "1", status="approved")
    pending = await committed_seed.question(bundle.document, bundle.section, "2", status="pending")
    await committed_seed.question_asset(pending, crop_key="documents/x/crops/q/dead.jpg")
    await committed_seed.session.commit()

    repo = _repo(bundle)
    # keep=[] 不能生成语法非法/语义空转的 `NOT IN ()`——必须显式走"删除全部非 approved"。
    dropped = await repo.finish_run(raw_json={"pipelineVersion": "test"}, keep=[], meta=ParsedDocumentMeta())

    remaining_ids = set(
        (
            await committed_seed.session.execute(
                select(Question.id).where(Question.document_id == bundle.document.id)
            )
        )
        .scalars()
        .all()
    )
    assert remaining_ids == {approved.id}
    assert dropped == ["documents/x/crops/q/dead.jpg"]


# ── 5：多页文档，raw_json 只写驱动行，但全部 run 行都 complete ────────


async def test_finish_run_completes_every_run_row_but_writes_raw_json_only_to_the_driver(
    committed_seed: _TrackingSeedFactory,
) -> None:
    bundle = await _bundle(committed_seed, page_count=5)
    for page_number in range(2, 6):
        await committed_seed.page(bundle.document, page_number)
    for page_number in range(1, 6):
        # status='running' 的 CHECK 约束要求 lease_owner/lease_expires_at 非空——用
        # 'queued' 规避（finish_run 本来就无条件把全部行覆盖成 complete，起始状态无关）。
        await committed_seed.extraction_run(bundle.document, page_number, status="queued")
    await committed_seed.session.commit()

    repo = _repo(bundle)
    await repo.finish_run(
        raw_json={"pipelineVersion": "test", "diagnostics": {}}, keep=[], meta=ParsedDocumentMeta()
    )

    run_rows = (
        await committed_seed.session.execute(
            select(ExtractionRun.page_number, ExtractionRun.status, ExtractionRun.raw_json)
            .where(ExtractionRun.document_id == bundle.document.id)
            .order_by(ExtractionRun.page_number)
        )
    ).all()
    assert len(run_rows) == 5
    assert {row.status for row in run_rows} == {"complete"}
    driver = next(row for row in run_rows if row.page_number == 1)
    others = [row for row in run_rows if row.page_number != 1]
    assert driver.raw_json is not None
    assert driver.raw_json["pipelineVersion"] == "test"
    assert all(row.raw_json is None for row in others)

    integrity_row = (
        await committed_seed.session.execute(
            text("SELECT page_count, complete_pages FROM document_integrity WHERE document_id = :id"),
            {"id": str(bundle.document.id)},
        )
    ).mappings().one()
    assert integrity_row["complete_pages"] == integrity_row["page_count"] == 5


# ── 6：租约丢失整体回滚，且不发进度事件 ───────────────────────────────


async def test_lease_loss_rolls_back_the_whole_transaction_and_emits_no_progress(
    committed_seed: _TrackingSeedFactory,
) -> None:
    bundle = await _bundle(committed_seed)
    await committed_seed.document_job(
        bundle.document,
        status="processing",
        lease_owner="worker-A",
        lease_expires_at=now() + timedelta(seconds=90),
        attempt=1,
    )
    await committed_seed.session.commit()

    progress = _RecordingProgress()
    # 构造时绑定的 lease_owner 跟数据库里实际持有租约的 worker 不一致——assert_lease
    # 必须在写入任何东西之前就抛 LeaseLostError。
    repo = SqlExtractionRepository(
        tenant_id=bundle.tenant.id, document_id=bundle.document.id, lease_owner="worker-B", progress=progress
    )
    draft = _draft(section_id=bundle.section.id, number="1")

    with pytest.raises(LeaseLostError):
        await repo.persist_question(draft, completed=[{"section": "default", "number": "1"}])

    count = (
        await committed_seed.session.execute(
            select(Question.id).where(Question.document_id == bundle.document.id)
        )
    ).all()
    assert count == []
    assert progress.calls == []


# ── 7：ensure_sections 幂等 ──────────────────────────────────────────


async def test_ensure_sections_is_idempotent_across_reruns(committed_seed: _TrackingSeedFactory) -> None:
    bundle = await _bundle(committed_seed)

    repo = _repo(bundle)
    sections = [
        ParsedSection(
            ordinal=5, label="新的一节", subject="数学", is_question_section=True, page_from=1, page_to=2
        )
    ]

    first = await repo.ensure_sections(sections)
    second = await repo.ensure_sections(sections)

    assert first == second
    assert first["新的一节"] is not None

    rows = (
        await committed_seed.session.execute(
            select(DocumentSection.id).where(
                DocumentSection.document_id == bundle.document.id, DocumentSection.ordinal == 5
            )
        )
    ).scalars().all()
    assert len(rows) == 1
    assert rows[0] == first["新的一节"]


# ── 8：documents 元数据仅空值回填 ─────────────────────────────────────


async def test_document_metadata_backfill_never_overwrites(committed_seed: _TrackingSeedFactory) -> None:
    bundle = await _bundle(committed_seed, source_region="上海")
    await committed_seed.session.commit()

    repo = _repo(bundle)
    await repo.finish_run(
        raw_json={"pipelineVersion": "test"},
        keep=[],
        meta=ParsedDocumentMeta(region="北京", year=2020, exam_type="期中考试", school="示例中学"),
    )

    doc_row = (
        await committed_seed.session.execute(select(Document).where(Document.id == bundle.document.id))
    ).scalar_one()
    assert doc_row.source_region == "上海"  # 已有值，不被覆盖
    assert doc_row.source_year == 2020  # 原本为空，写入
    assert doc_row.source_exam_type == "期中考试"
    assert doc_row.source_school == "示例中学"


async def test_document_metadata_backfill_rejects_out_of_range_year(
    committed_seed: _TrackingSeedFactory,
) -> None:
    too_old = await _bundle(committed_seed)
    repo_old = SqlExtractionRepository(
        tenant_id=too_old.tenant.id, document_id=too_old.document.id, lease_owner=None
    )
    await repo_old.finish_run(raw_json={}, keep=[], meta=ParsedDocumentMeta(year=1899))

    too_new = await _bundle(committed_seed)
    repo_new = SqlExtractionRepository(
        tenant_id=too_new.tenant.id, document_id=too_new.document.id, lease_owner=None
    )
    await repo_new.finish_run(raw_json={}, keep=[], meta=ParsedDocumentMeta(year=2201))

    old_row = (
        await committed_seed.session.execute(select(Document).where(Document.id == too_old.document.id))
    ).scalar_one()
    new_row = (
        await committed_seed.session.execute(select(Document).where(Document.id == too_new.document.id))
    ).scalar_one()
    assert old_row.source_year is None
    assert new_row.source_year is None


# ── 补充覆盖：其余方法（claim/activate_run/renew_lease/release_lease/load_context/
# find_completed_run/load_stored_diagnostics/write_stream_meta/write_progress/finalize）
# 不在 brief 列出的 8 条必需用例里，但 Port 有 14 个方法，逐一跑通才算真的实现了整个契约。


async def test_claim_then_activate_run_then_renew_then_release_lease(
    committed_seed: _TrackingSeedFactory,
) -> None:
    bundle = await _bundle(committed_seed)
    await committed_seed.document_job(bundle.document, status="queued", attempt=0)
    await committed_seed.session.commit()

    repo = _repo(bundle, lease_owner="worker-1")
    outcome = await repo.claim()
    assert outcome.claimed is True
    assert outcome.reason == "claimed"
    assert outcome.attempt == 1

    active = await repo.activate_run(
        idempotency_key=f"{bundle.document.id}:page:1:extract-v4",
        page_id=bundle.page.id,
        page_number=1,
        profile_id=uuid4(),
        provider="anthropic-messages",
        model="claude",
    )
    assert active.attempt == 1

    run_row = (
        await committed_seed.session.execute(
            select(ExtractionRun).where(ExtractionRun.document_id == bundle.document.id)
        )
    ).scalar_one()
    assert run_row.status == ExtractionRunStatus.RUNNING
    assert run_row.lease_owner == "worker-1"

    assert await repo.renew_lease() is True

    await repo.release_lease()
    job_row = (
        await committed_seed.session.execute(
            select(DocumentJob).where(DocumentJob.document_id == bundle.document.id)
        )
    ).scalar_one()
    assert job_row.status == DocumentJobStatus.QUEUED
    assert job_row.lease_owner is None


async def test_claim_reports_not_queued_when_job_already_processing(
    committed_seed: _TrackingSeedFactory,
) -> None:
    bundle = await _bundle(committed_seed)
    await committed_seed.document_job(
        bundle.document,
        status="processing",
        lease_owner="someone-else",
        lease_expires_at=now() + timedelta(seconds=90),
        attempt=1,
    )
    await committed_seed.session.commit()

    outcome = await _repo(bundle, lease_owner="worker-2").claim()

    assert outcome.claimed is False
    assert outcome.reason == "not_queued"


async def test_load_context_returns_pages_sections_profile_and_approved_keys(
    committed_seed: _TrackingSeedFactory,
) -> None:
    bundle = await _bundle(committed_seed)
    await committed_seed.page(bundle.document, 2)
    profile_id = uuid4()
    await committed_seed.document_job(bundle.document, status="queued", profile_id=profile_id)
    await committed_seed.question(bundle.document, bundle.section, "1", status="approved")
    await committed_seed.session.commit()

    ctx = await _repo(bundle).load_context()

    assert ctx.document_id == bundle.document.id
    assert ctx.page_count == bundle.document.page_count
    assert {p.page_number for p in ctx.pages} == {1, 2}
    assert ctx.sections[0].label == bundle.section.label
    assert (bundle.section.id, "1") in ctx.approved_keys
    assert ctx.profile_id == profile_id


async def test_find_completed_run_returns_none_then_the_row_once_marked_complete(
    committed_seed: _TrackingSeedFactory,
) -> None:
    bundle = await _bundle(committed_seed)
    key = f"{bundle.document.id}:page:1:extract-v4"
    assert await _repo(bundle).find_completed_run(key) is None

    await committed_seed.extraction_run(
        bundle.document,
        1,
        status="complete",
        idempotency_key=key,
        provider="anthropic-messages",
        model="claude",
        raw_json={"a": 1},
    )
    await committed_seed.session.commit()

    found = await _repo(bundle).find_completed_run(key)
    assert found is not None
    assert found.provider == "anthropic-messages"
    assert found.raw_json == {"a": 1}


async def test_load_stored_diagnostics_reads_the_driver_rows_raw_json(
    committed_seed: _TrackingSeedFactory,
) -> None:
    bundle = await _bundle(committed_seed)
    assert await _repo(bundle).load_stored_diagnostics() is None

    await committed_seed.extraction_run(bundle.document, 1, raw_json={"diagnostics": {"x": 1}})
    await committed_seed.session.commit()

    diagnostics = await _repo(bundle).load_stored_diagnostics()
    assert diagnostics == {"diagnostics": {"x": 1}}


async def test_write_stream_meta_and_write_progress_update_document_job(
    committed_seed: _TrackingSeedFactory,
) -> None:
    bundle = await _bundle(committed_seed)
    await committed_seed.document_job(
        bundle.document,
        status="processing",
        lease_owner="worker-1",
        lease_expires_at=now() + timedelta(seconds=90),
    )
    await committed_seed.session.commit()

    repo = _repo(bundle, lease_owner="worker-1")
    await repo.write_stream_meta(
        question_total=12, meta=ParsedDocumentMeta(subject="数学"), content_kind=None
    )
    await repo.write_progress(phase="receiving", message="已识别 3/12 题")

    job_row = (
        await committed_seed.session.execute(
            select(DocumentJob).where(DocumentJob.document_id == bundle.document.id)
        )
    ).scalar_one()
    assert job_row.question_total == 12
    assert job_row.stream_phase == "receiving"
    assert job_row.stream_message == "已识别 3/12 题"


async def test_write_stream_meta_updates_document_content_kind_when_given(
    committed_seed: _TrackingSeedFactory,
) -> None:
    """content_kind 非 None 时要真的写进 documents.content_kind——08b 新增。"""
    bundle = await _bundle(committed_seed)
    await committed_seed.document_job(
        bundle.document,
        status="processing",
        lease_owner="worker-1",
        lease_expires_at=now() + timedelta(seconds=90),
    )
    await committed_seed.session.commit()

    repo = _repo(bundle, lease_owner="worker-1")
    await repo.write_stream_meta(
        question_total=5, meta=ParsedDocumentMeta(), content_kind=ContentKind.QUESTIONS_ONLY
    )

    document_row = (
        await committed_seed.session.execute(select(Document).where(Document.id == bundle.document.id))
    ).scalar_one()
    assert document_row.content_kind == ContentKind.QUESTIONS_ONLY


async def test_write_stream_meta_leaves_content_kind_untouched_when_none(
    committed_seed: _TrackingSeedFactory,
) -> None:
    """content_kind=None（降级情形）不该用「不知道」覆盖掉已有的判定值。"""
    bundle = await _bundle(committed_seed)
    await committed_seed.document_job(
        bundle.document,
        status="processing",
        lease_owner="worker-1",
        lease_expires_at=now() + timedelta(seconds=90),
    )
    await committed_seed.session.execute(
        update(Document)
        .where(Document.id == bundle.document.id)
        .values(content_kind=ContentKind.WITH_ANSWERS)
    )
    await committed_seed.session.commit()

    repo = _repo(bundle, lease_owner="worker-1")
    await repo.write_stream_meta(question_total=5, meta=ParsedDocumentMeta(), content_kind=None)

    document_row = (
        await committed_seed.session.execute(select(Document).where(Document.id == bundle.document.id))
    ).scalar_one()
    assert document_row.content_kind == ContentKind.WITH_ANSWERS


async def test_finalize_writes_document_job_run_status_and_resets_failure_streak(
    committed_seed: _TrackingSeedFactory,
) -> None:
    bundle = await _bundle(committed_seed)
    await committed_seed.document_job(
        bundle.document,
        status="processing",
        lease_owner="worker-1",
        lease_expires_at=now() + timedelta(seconds=90),
    )
    await committed_seed.extraction_run(
        bundle.document,
        1,
        status="running",
        idempotency_key=f"{bundle.document.id}:page:1:extract-v4",
        lease_owner="worker-1",
        lease_expires_at=now() + timedelta(seconds=90),
    )
    await committed_seed.tenant_settings(bundle.tenant, extraction_failure_streak=2)
    await committed_seed.session.commit()

    decision = TerminalDecision(
        document_status=DocumentStatus.REVIEWING,
        job_status=DocumentJobStatus.COMPLETE,
        run_status=ExtractionRunStatus.COMPLETE,
        stream_phase="complete",
        stream_message="整卷识别完成，进入人工审核",
        terminal_error=None,
        error_code=None,
        next_attempt_at=None,
        reset_failure_streak=True,
    )
    await _repo(bundle, lease_owner="worker-1").finalize(decision)

    doc_row = (
        await committed_seed.session.execute(select(Document).where(Document.id == bundle.document.id))
    ).scalar_one()
    assert doc_row.status == DocumentStatus.REVIEWING
    assert doc_row.error is None

    job_row = (
        await committed_seed.session.execute(
            select(DocumentJob).where(DocumentJob.document_id == bundle.document.id)
        )
    ).scalar_one()
    assert job_row.status == DocumentJobStatus.COMPLETE
    assert job_row.lease_owner is None
    assert job_row.finished_at is not None

    run_row = (
        await committed_seed.session.execute(
            select(ExtractionRun).where(ExtractionRun.document_id == bundle.document.id)
        )
    ).scalar_one()
    assert run_row.status == ExtractionRunStatus.COMPLETE
    assert run_row.lease_owner is None

    settings_row = (
        await committed_seed.session.execute(
            select(TenantSettings).where(TenantSettings.tenant_id == bundle.tenant.id)
        )
    ).scalar_one()
    assert settings_row.extraction_failure_streak == 0


# ── finding 1（fix round 1，T8/T14 联合）—— replay 必须真的 finalize 一个卡在
# finish_run()/finalize() 两次提交之间的任务 ─────────────────────────────────────
#
# 旧实现的 `_reconcile_replay`（`jianti_domains.ingestion.service`）只读一遍
# `load_stored_diagnostics()` 就返回，从不调用 `repo.finalize()`。worker 如果恰好在
# `finish_run()` 提交之后、`finalize()` 提交之前被杀掉，`extraction_runs` 已经是
# complete（`raw_json` 已写），但 `document_jobs` 永远卡在 processing——租约自然过期后
# 被回收、提升回 queued，下一个接手的 worker 走到 replay 分支时同样只读一遍就返回，
# `attempt` 一路涨到 `MAX_ATTEMPTS` 后被误判成 failed，即使整卷识别本身早就彻底成功。


async def test_reconcile_document_replay_finalizes_a_job_stuck_between_finish_run_and_finalize(
    committed_seed: _TrackingSeedFactory,
) -> None:
    """崩溃发生在 `finish_run()` 提交之后、`finalize()` 提交之前的确定性复现：

    直接把 `extraction_runs` 驱动行摆成 complete（`raw_json` 已写），`document_jobs`
    留在 processing、租约属于"下一个真正接手的 worker"（这里不需要真的经过
    `dispatch_tick` 的回收/重新入队循环——那是 T10/T11 的职责，不在本任务改动范围内；
    构造一个 `lease_owner` 与数据库当前持有者一致的 repo，就是在模拟"这个 worker 刚刚
    `claim_job()` 成功"这一刻）。`reconcile_document(repo=repo)`（没有 `state`/`failure`，
    即 replay 分支）必须真的把这份文档终结掉。
    """
    bundle = await _bundle(committed_seed)
    idempotency_key = f"{bundle.document.id}:page:1:extract-v4"
    await committed_seed.document_job(
        bundle.document,
        status="processing",
        lease_owner="worker-new",
        lease_expires_at=now() + timedelta(seconds=90),
        attempt=3,
    )
    await committed_seed.extraction_run(
        bundle.document,
        1,
        status="complete",
        idempotency_key=idempotency_key,
        raw_json={"pipelineVersion": "whole-document-stream-v3", "diagnostics": {"acceptedTotal": 1}},
    )
    await committed_seed.session.commit()

    repo = _repo(bundle, lease_owner="worker-new")
    result = await reconcile_document(repo=repo, storage=InMemoryStorage())

    assert result.decision.job_status is DocumentJobStatus.COMPLETE
    assert result.decision.run_status is ExtractionRunStatus.COMPLETE
    assert result.decision.document_status is DocumentStatus.REVIEWING
    assert result.decision.reset_failure_streak is True

    doc_row = (
        await committed_seed.session.execute(select(Document).where(Document.id == bundle.document.id))
    ).scalar_one()
    job_row = (
        await committed_seed.session.execute(
            select(DocumentJob).where(DocumentJob.document_id == bundle.document.id)
        )
    ).scalar_one()
    assert doc_row.status == DocumentStatus.REVIEWING
    # 这才是这条测试真正要证明的事：卡了三次尝试的 processing 状态被真正终结掉了，
    # 不再是"读一遍诊断信息就默默返回"——租约也被清空，不会再有下一次 90 秒的空等。
    assert job_row.status == DocumentJobStatus.COMPLETE
    assert job_row.lease_owner is None
    assert job_row.lease_expires_at is None

    # 幂等安全：对一份"已经彻底终结"的文档再来一次 replay——这次模拟没有持有租约的
    # 调用方（比如 HTTP 的 finalize 路由重新拉取一次结果，见 `_reconcile_replay` 的
    # 说明）。不能报错，也不能把状态改坏；`SqlExtractionRepository.finalize()` 是一条
    # 按 document_id 做的无条件 UPDATE，`lease_owner=None` 的调用方会让 `assert_lease`
    # 整体跳过，不受 document_jobs 当前已经是 complete（不是 processing）这件事影响。
    replay_repo = _repo(bundle, lease_owner=None)
    second_result = await reconcile_document(repo=replay_repo, storage=InMemoryStorage())

    assert second_result.decision.job_status is DocumentJobStatus.COMPLETE
    assert second_result.decision.document_status is DocumentStatus.REVIEWING

    job_row_after_second_call = (
        await committed_seed.session.execute(
            select(DocumentJob).where(DocumentJob.document_id == bundle.document.id)
        )
    ).scalar_one()
    assert job_row_after_second_call.status == DocumentJobStatus.COMPLETE


# ── finalize() 转发终态字段给 ProgressPublisher（Task 13 review 修复轮 1，finding 1）──
#
# 修复前 finalize() 只转发 phase/message，导致 progress.py::_infer_kind() 永远判不出
# kind="job"/"done"——租户维度的队列总览频道对每一次终态转换都保持沉默,即使
# document_jobs 已经真的写到了新状态（成功/失败/进 retry_wait 三条路径都是）。下面三个
# 测试各自驱动一遍真正的 ProgressBus（用一个只实现 incr/expire/publish/get 四个命令的
# 假 Redis 客户端，跟 tests/unit/test_progress_events.py 的做法同构），断言 finalize()
# 转发的字段经过 ProgressBus 真实的 _infer_kind() 之后，确实落到了 queue 频道——而不是
# 只断言"kwargs 里有几个看起来相关的 key"这种间接推断。


class _MinimalFakeRedis:
    """``ProgressBus`` 用到的四个命令的最小假实现；``pubsub()`` 不会被 ``publish()``

    调用，这里只声明满足结构类型、真调用则报错，避免这几个测试意外依赖到订阅路径。
    """

    def __init__(self) -> None:
        self._counters: dict[str, int] = {}
        self.channels: dict[str, list[str]] = defaultdict(list)

    async def incr(self, name: str) -> int:
        self._counters[name] = self._counters.get(name, 0) + 1
        return self._counters[name]

    async def expire(self, name: str, time: int) -> bool:
        return True

    async def publish(self, channel: str, message: str) -> int:
        self.channels[channel].append(message)
        return 1

    async def get(self, name: str) -> str | None:
        value = self._counters.get(name)
        return None if value is None else str(value)

    def pubsub(self) -> Any:
        raise NotImplementedError("finalize() 不订阅，这几个测试不该走到这里")

    async def aclose(self) -> None:
        return None


async def _seed_finalizable_job(
    committed_seed: _TrackingSeedFactory, bundle: Bundle, *, worker: str = "worker-1"
) -> None:
    await committed_seed.document_job(
        bundle.document,
        status="processing",
        lease_owner=worker,
        lease_expires_at=now() + timedelta(seconds=90),
    )
    await committed_seed.extraction_run(
        bundle.document,
        1,
        status="running",
        idempotency_key=f"{bundle.document.id}:page:1:extract-v4",
        lease_owner=worker,
        lease_expires_at=now() + timedelta(seconds=90),
    )
    await committed_seed.session.commit()


def _queue_events(fake_redis: _MinimalFakeRedis, tenant_id: UUID) -> list[ProgressEvent]:
    return [ProgressEvent.from_json(raw) for raw in fake_redis.channels[queue_channel(tenant_id)]]


async def test_finalize_success_reaches_the_queue_channel_as_a_done_event(
    committed_seed: _TrackingSeedFactory,
) -> None:
    """成功终态（无重试、无报错）只转发 ``status``，不无条件转发

    ``next_attempt_at``/``last_error``——``_infer_kind()`` 因此判定为 ``kind="done"``,
    租户队列总览频道收到它（修复前完全收不到任何事件，这正是 finding 1 的核心问题）。
    """
    bundle = await _bundle(committed_seed)
    await _seed_finalizable_job(committed_seed, bundle)

    fake_redis = _MinimalFakeRedis()
    decision = TerminalDecision(
        document_status=DocumentStatus.REVIEWING,
        job_status=DocumentJobStatus.COMPLETE,
        run_status=ExtractionRunStatus.COMPLETE,
        stream_phase="complete",
        stream_message="整卷识别完成，进入人工审核",
        terminal_error=None,
        error_code=None,
        next_attempt_at=None,
        reset_failure_streak=True,
    )

    await _repo(bundle, lease_owner="worker-1", progress=ProgressBus(fake_redis)).finalize(decision)

    events = _queue_events(fake_redis, bundle.tenant.id)
    assert [event.kind for event in events] == ["done"]
    assert events[0].status == "complete"
    assert events[0].next_attempt_at is None
    assert events[0].last_error is None


async def test_finalize_failure_reaches_the_queue_channel_as_a_job_event(
    committed_seed: _TrackingSeedFactory,
) -> None:
    """失败终态（带 ``terminal_error``）转发 ``status`` + ``last_error``——

    ``_infer_kind()`` 判定为 ``kind="job"``（不是 ``"done"``：``status`` 落在终态集合但
    同时出现了 ``last_error`` 这个 job-suffix 字段，见 progress.py::_infer_kind 与
    test_progress_events.py::test_terminal_status_without_job_suffix_fields_is_done 的
    第二个场景）——仍然到达队列频道，这正是 finding 1 要求的"job 或 done 都算修复"。
    """
    bundle = await _bundle(committed_seed)
    await _seed_finalizable_job(committed_seed, bundle)

    fake_redis = _MinimalFakeRedis()
    decision = TerminalDecision(
        document_status=DocumentStatus.FAILED,
        job_status=DocumentJobStatus.FAILED,
        run_status=ExtractionRunStatus.FAILED,
        stream_phase="error",
        stream_message="模型返回错误",
        terminal_error="上游模型返回 500",
        error_code="upstream_error",
        next_attempt_at=None,
        reset_failure_streak=False,
    )

    await _repo(bundle, lease_owner="worker-1", progress=ProgressBus(fake_redis)).finalize(decision)

    events = _queue_events(fake_redis, bundle.tenant.id)
    assert [event.kind for event in events] == ["job"]
    assert events[0].status == "failed"
    assert events[0].last_error == "上游模型返回 500"


async def test_finalize_retry_wait_reaches_the_queue_channel_as_a_job_event(
    committed_seed: _TrackingSeedFactory,
) -> None:
    """retry_wait 终态转发 ``status`` + ``next_attempt_at`` + ``last_error``——三者都是

    job-suffix 字段，``_infer_kind()`` 判定为 ``kind="job"``（任务还在队列里，只是进了
    退避等待，不是彻底结束）。
    """
    bundle = await _bundle(committed_seed)
    await _seed_finalizable_job(committed_seed, bundle)

    fake_redis = _MinimalFakeRedis()
    next_attempt_at = now() + timedelta(seconds=30)
    decision = TerminalDecision(
        document_status=DocumentStatus.EXTRACTING,
        job_status=DocumentJobStatus.RETRY_WAIT,
        run_status=ExtractionRunStatus.RETRY_WAIT,
        stream_phase="retry_wait",
        stream_message="等待重试",
        terminal_error="上游超时",
        error_code="timeout",
        next_attempt_at=next_attempt_at,
        reset_failure_streak=False,
    )

    await _repo(bundle, lease_owner="worker-1", progress=ProgressBus(fake_redis)).finalize(decision)

    events = _queue_events(fake_redis, bundle.tenant.id)
    assert [event.kind for event in events] == ["job"]
    assert events[0].status == "retry_wait"
    assert events[0].next_attempt_at is not None
    assert events[0].last_error == "上游超时"


# ── fix round 1, finding 1：真实多页流水线的端到端回归 ─────────────────────
#
# 这是本轮修复里最重要的一条测试：上面所有 finish_run() 相关的用例（包括
# 「5：多页文档」那一条）都是用 committed_seed.extraction_run() 这个 fixture 捷径
# 直接手工造好每一页的 extraction_runs 行，再单独调 finish_run() 验证它们被正确
# 置为 complete——这样写完全测不出真正的 bug，因为真正的 bug 出在"这些行从哪来"
# 这一步：生产代码里唯一会创建 extraction_runs 行的两个入口是
# enqueue_document_extraction()（fix 之前什么都不建）与 activate_run()（永远只建
# page_number=1 那一行）。下面这条测试刻意不走 fixture 捷径,完整重放 worker 真实
# 会依次调用的四个函数,任何一步的回归都会让最后一步的断言炸掉。


async def test_multi_page_document_reaches_review_ready_through_the_real_pipeline(
    committed_seed: _TrackingSeedFactory,
) -> None:
    """3 页文档走真实 enqueue_document_extraction() → claim() → activate_run()

    （page 1，与 assemble_extraction_request 的调用方式完全一致）→ finish_run() 之后，
    document_integrity 视图的 complete_pages 必须追上 page_count（=3），
    DocumentIntegrity.pages_ok 与 review_ready() 必须都是 True。

    fix 之前：enqueue_document_extraction() 从不为 page 2/3 建 extraction_runs 行，
    finish_run() 那条不按 page_number 过滤的 UPDATE 因此只碰得到 page 1 一行，
    complete_pages 永远卡在 1，pages_ok 永久 False——多页文档（绝大多数真实试卷）
    永远走不出审核待定态。用 `git stash` 临时清空 repository.py 里
    enqueue_document_extraction() 的改动重跑这一条测试可以直接复现：
    complete_pages == 1 != page_count == 3，断言失败。
    """
    bundle = await _bundle(committed_seed, page_count=3)
    await committed_seed.page(bundle.document, 2)
    await committed_seed.page(bundle.document, 3)
    # questions_ok 也要为真，review_ready() 才能整体为 True——不只是 pages_ok。
    await committed_seed.question(bundle.document, bundle.section, "1", status="approved")
    await committed_seed.session.commit()

    # 1) 真实 enqueue_document_extraction()——必须为 page 2/3 建占位行（page 1 的行
    #    仍然只归 activate_run() 管，这里不应该碰它）。
    await enqueue_document_extraction(
        committed_seed.session, tenant_id=bundle.tenant.id, document_id=bundle.document.id
    )
    await committed_seed.session.commit()

    placeholder_rows = (
        await committed_seed.session.execute(
            select(
                ExtractionRun.page_number,
                ExtractionRun.status,
                ExtractionRun.provider,
                ExtractionRun.model,
                ExtractionRun.idempotency_key,
            )
            .where(ExtractionRun.document_id == bundle.document.id)
            .order_by(ExtractionRun.page_number)
        )
    ).all()
    assert [row.page_number for row in placeholder_rows] == [2, 3]
    assert all(row.status == ExtractionRunStatus.QUEUED for row in placeholder_rows)
    assert all(
        row.idempotency_key == f"{bundle.document.id}:page:{row.page_number}:extract-v4"
        for row in placeholder_rows
    )

    # 双击"开始识别"必须是彻底的 no-op，不抛 IntegrityError，也不留下重复行
    # （fix round 1, finding 2）。
    await enqueue_document_extraction(
        committed_seed.session, tenant_id=bundle.tenant.id, document_id=bundle.document.id
    )
    await committed_seed.session.commit()
    dedup_count = (
        await committed_seed.session.execute(
            select(ExtractionRun.id).where(ExtractionRun.document_id == bundle.document.id)
        )
    ).all()
    assert len(dedup_count) == 2

    # 2) 真实 claim_job()——repo.claim() 直接委托给
    #    jianti_adapters.queue.lease.claim_job，与 worker 拿租约的方式完全一致
    #    （见 test_claim_then_activate_run_then_renew_then_release_lease 的同款用法）。
    repo = _repo(bundle, lease_owner="worker-1")
    outcome = await repo.claim()
    assert outcome.claimed is True

    # 3) 真实 activate_run()——与 assemble_extraction_request 的调用方式逐字段一致：
    #    永远只针对 page_number=1。
    await repo.activate_run(
        idempotency_key=f"{bundle.document.id}:page:1:extract-v4",
        page_id=bundle.page.id,
        page_number=1,
        profile_id=uuid4(),
        provider="anthropic-messages",
        model="claude",
    )

    # 4) 真实 finish_run()——reconcile_document 成功路径唯一的写入点。
    await repo.finish_run(
        raw_json={"pipelineVersion": "test"}, keep=[(bundle.section.id, "1")], meta=ParsedDocumentMeta()
    )

    # 5) 直接查真实 document_integrity 视图（0002_invariants.py 的 LATERAL 子查询）。
    view_row = (
        await committed_seed.session.execute(
            text("SELECT page_count, complete_pages FROM document_integrity WHERE document_id = :id"),
            {"id": str(bundle.document.id)},
        )
    ).mappings().one()
    assert view_row["page_count"] == 3
    assert view_row["complete_pages"] == view_row["page_count"] == 3

    # 6) 再走一遍 load_integrity()（HTTP /documents/{id} 路由实际读的那条路径）与
    #    jianti_domains.ingestion.integrity 的纯逻辑判定。
    integrity = await repo.load_integrity()
    assert integrity.page_count == 3
    assert sorted(integrity.complete_page_numbers) == [1, 2, 3]
    assert integrity.incomplete_page_numbers == ()
    assert integrity.pages_ok is True
    assert review_ready(integrity) is True


# ── fix round 1, finding 2：真正并发的双击入队 ────────────────────────────


async def test_concurrent_enqueue_calls_never_raise_or_duplicate_rows(
    committed_engine: AsyncEngine, committed_tenant: Any
) -> None:
    """两条真正独立的物理连接（``committed_engine`` 用 ``NullPool``,与

    ``test_claim_concurrency.py`` 验证并发用的是同一套基础设施）同时对**同一个、此前
    完全没有 document_jobs/extraction_runs 行的** document_id 调用
    ``enqueue_document_extraction()``——这是单进程内的竞态（同一个事件循环里的两个
    协程），不是跨进程/跨机器场景,但两条连接是 PostgreSQL 眼里真正的两个并发客户端,
    足以复现"两个事务都在同一行还不存在的那一刻读到‘不存在’,都打算 INSERT"这个窗口。
    没有用 ``db_session`` 是因为它把整个测试绑在一条连接的一个事务上,同一条连接内的
    "并发"会退化成协程调度顺序决定的、没有争用的顺序执行,测不出任何东西——与
    ``test_claim_concurrency.py`` 模块 docstring「为什么两个测试都不能用 db_session」
    一节是同一个理由。

    fix 之前的 ``session.get(DocumentJob, document_id, with_for_update=True)``
    get-or-create 在这个场景下会让其中一个 worker 在 INSERT 时撞上未捕获的
    ``IntegrityError``（``asyncio.gather`` 会把它重新抛出，这条测试会失败）；fix 之后
    ``_insert_if_absent()`` 把冲突当成"已经有人插过了",两个 worker 都必须干净返回,
    最终恰好留下一行 ``document_jobs`` 与"页数-1"行 ``extraction_runs`` 占位记录,一行
    都不多。
    """
    tenant = await committed_tenant.tenant()

    async with AsyncSession(committed_engine, expire_on_commit=False) as seed_session, seed_session.begin():
        document = Document(
            tenant_id=tenant.id,
            name="并发入队测试文档",
            mime_type="application/pdf",
            status="reviewing",
            page_count=3,
        )
        seed_session.add(document)
        await seed_session.flush()
        seed_session.add_all(
            [
                Page(
                    tenant_id=tenant.id,
                    document_id=document.id,
                    page_number=page_number,
                    storage_key=f"documents/{document.id}/pages/{page_number:04d}.jpg",
                    width=1000,
                    height=1400,
                    status="ready",
                )
                for page_number in (1, 2, 3)
            ]
        )
    document_id = document.id

    barrier = asyncio.Barrier(2)

    async def worker() -> None:
        async with AsyncSession(committed_engine, expire_on_commit=False) as session, session.begin():
            await barrier.wait()
            await enqueue_document_extraction(session, tenant_id=tenant.id, document_id=document_id)

    # 两个 worker 里只要有一个撞上未捕获的 IntegrityError，asyncio.gather 就会把它
    # 重新抛出，这条测试会直接失败在这一行——不需要额外的 try/except 去"验证没有异常"。
    await asyncio.gather(worker(), worker())

    async with AsyncSession(committed_engine, expire_on_commit=False) as check_session:
        job_rows = (
            await check_session.execute(select(DocumentJob).where(DocumentJob.document_id == document_id))
        ).scalars().all()
        run_rows = (
            await check_session.execute(
                select(ExtractionRun.page_number).where(ExtractionRun.document_id == document_id)
            )
        ).scalars().all()

    assert len(job_rows) == 1
    assert sorted(page_number for page_number in run_rows if page_number is not None) == [2, 3]
