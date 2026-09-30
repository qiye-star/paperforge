"""变式采用（docs/rebuild/11 Task 10，§3.2③、§4.3、§4.4）——真实 PostgreSQL 上才测得出的三件事：

1. **检查点 ③**：生成完成后另一个连接改了原题 → ``source_changed``，没有合成文档、没有新题、没有 PNG；
   锁内那一次也要拦得住（预检之后、``FOR UPDATE`` 锁原题之前被改）；预检之后原题被删（外键把运行的
   ``source_question_id`` 置空）同样是 ``source_changed``，不是状态冲突。
2. **两阶段清理**：题图 PNG 在事务之前写进存储；事务里第一条 ``INSERT INTO questions`` 失败（engine
   事件打桩）→ 异常冒出、事务回滚、存储里一张 PNG 都不剩，运行与候选原样留在 ``awaiting_teacher``。
3. **并发采用同一批**：两个独立连接（``committed_engine``，``NullPool``）同时采用同一批，会合点放在
   「两边都已写好 PNG、都还没锁运行」（存储的 ``put_bytes`` 里等一个 ``asyncio.Barrier``）——逼两边都越过
   非锁预检，胜负由 ``SELECT ... FOR UPDATE`` 锁住运行之后的复查决定：恰好一个成功，输家看到 ``complete``
   → 409 ``variation_run_state_conflict``，它写的 PNG 被删掉。赢家顺带验证 PostgreSQL 上的整条写入
   （0002 触发器、标签 SAVEPOINT、``timestamptz``）。

运行与候选直接落库（不经模型）：哈希由 ``load_variation_source`` + ``variation_source_hash`` 现场算出，
与生成端点检查点 ① 记下的是同一个值。存储用 ``InMemoryStorage``（「对象确实写了又确实删了」在内存里
看得最清楚）。
"""

from __future__ import annotations

import asyncio
import re
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any
from uuid import UUID, uuid4

import pytest
from sqlalchemy import delete, event, func, select, update
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession

from jianti_adapters.bank import variation_service
from jianti_adapters.bank.snapshots import load_variation_source
from jianti_adapters.bank.variation_service import accept_variation_candidates
from jianti_adapters.db.enums import (
    AssetKind,
    DocumentStatus,
    QuestionStatus,
    QuestionType,
    QuestionVisibility,
    TagSource,
    VariationCandidateStatus,
    VariationDiagramMode,
    VariationQualityMode,
    VariationRunStatus,
)
from jianti_adapters.db.models.bank import (
    Question,
    QuestionAsset,
    QuestionTag,
    Tag,
    TagCatalog,
    VariationCandidate,
    VariationRun,
)
from jianti_adapters.db.models.ingestion import Document, DocumentSection
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_core.errors import SourceChangedError, VariationRunStateConflictError
from jianti_core.types import Role, TenantContext
from jianti_domains.bank.variation_hash import variation_source_hash
from jianti_domains.bank.variations import GENERATED_DOCUMENT_MIME
from jianti_domains.ports import ObjectStat
from jianti_domains.storage_keys import Bucket, generated_key
from tests.integration.conftest import CommittedTenantFactory

_TIMEOUT_SECONDS = 30
_CATALOG_TAG = "一元一次方程"
_DIAGRAM = {
    "version": 1,
    "kind": "geometry",
    "altText": "数轴上的点 A",
    "elements": [{"type": "point", "at": [100, 100], "label": "A"}],
}
_QUESTION_INSERT = re.compile(r"^\s*INSERT INTO questions\b", re.IGNORECASE)


def _content(
    stem: str, *, diagram: dict[str, Any] | None = None, tags: tuple[str, ...] = ()
) -> dict[str, Any]:
    """与 ``ValidatedVariation.to_content_json()`` 同一键序。"""
    return {
        "type": "single",
        "stem": stem,
        "options": [{"key": "A", "content": "3"}, {"key": "B", "content": "4"}],
        "answer": "B",
        "analysis": "移项计算即可。",
        "tags": list(tags),
        "changeNote": "改变数值",
        "diagram": diagram,
    }


@dataclass(frozen=True)
class _Seeded:
    tenant_id: UUID
    question_id: UUID
    run_id: UUID
    candidate_ids: list[UUID]


async def _seed_run(engine: AsyncEngine, tenant_id: UUID) -> _Seeded:
    """一道在题库里的原题 + 一条等待教师处理的运行（两道候选都带题图，第一道带一个目录里的标签）。"""
    async with AsyncSession(engine, expire_on_commit=False) as session, session.begin():
        document = Document(
            tenant_id=tenant_id,
            name="采用测试试卷",
            mime_type="application/pdf",
            status=DocumentStatus.COMPLETE,
            page_count=1,
            subject="数学",
            grade="初二",
            source_region="浙江",
        )
        session.add(document)
        await session.flush()
        section = DocumentSection(tenant_id=tenant_id, document_id=document.id, ordinal=1, label="第一部分")
        session.add(section)
        await session.flush()
        question = Question(
            tenant_id=tenant_id,
            document_id=document.id,
            section_id=section.id,
            number="1",
            type=QuestionType.SINGLE,
            stem="已知 x + 1 = 3，求 x 的值是多少？",
            options=[{"key": "A", "content": "1"}, {"key": "B", "content": "2"}],
            answer="B",
            analysis="移项得 x = 2。",
            page_number=1,
            bbox={"x": 0, "y": 0, "width": 100, "height": 100},
            status=QuestionStatus.APPROVED,
            needs_human_review=False,
            # school：这些用例的调用方没有用户身份（user_id=None），private 题对谁都不可见（A5b）。
            visibility=QuestionVisibility.SCHOOL,
        )
        session.add_all(
            [question, TagCatalog(tenant_id=tenant_id, subject="数学", stage="middle", name=_CATALOG_TAG)]
        )

    async with AsyncSession(engine, expire_on_commit=False) as session:
        source = await load_variation_source(session, tenant_id=tenant_id, question_id=question.id)
        assert source is not None
        run = VariationRun(
            tenant_id=tenant_id,
            source_question_id=question.id,
            source_snapshot_hash=variation_source_hash(source.snapshot),
            idempotency_key=uuid4().hex,
            quality_mode=VariationQualityMode.REVIEWED,
            diagram_mode=VariationDiagramMode.AUTO,
            requested_count=2,
            difficulty="similar",
            status=VariationRunStatus.AWAITING_TEACHER,
            result_json={"stage_history": [{"stage": "generating", "at": "2026-09-27T00:00:00+00:00"}]},
        )
        session.add(run)
        await session.flush()
        review = {
            "mode": "multi_agent",
            "status": "passed",
            "score": 90,
            "issues": [],
            "reviewer": "审校模型",
        }
        candidates = [
            VariationCandidate(
                tenant_id=tenant_id,
                run_id=run.id,
                ordinal=1,
                content_json=_content(
                    "已知 x + 2 = 6，求 x 的值是多少？", diagram=_DIAGRAM, tags=(_CATALOG_TAG,)
                ),
                review_json=review,
                status=VariationCandidateStatus.AWAITING_TEACHER,
            ),
            VariationCandidate(
                tenant_id=tenant_id,
                run_id=run.id,
                ordinal=2,
                content_json=_content("已知 x + 5 = 9，求 x 的值是多少？", diagram=_DIAGRAM),
                review_json=review,
                status=VariationCandidateStatus.AWAITING_TEACHER,
            ),
        ]
        session.add_all(candidates)
        await session.commit()
    return _Seeded(
        tenant_id=tenant_id,
        question_id=question.id,
        run_id=run.id,
        candidate_ids=[candidate.id for candidate in candidates],
    )


def _ctx(tenant_id: UUID) -> TenantContext:
    return TenantContext(tenant_id=tenant_id, role=Role.TEACHER, user_id=None)


async def _objects(storage: InMemoryStorage) -> list[str]:
    return [stat.key async for stat in storage.list_objects(bucket=Bucket.DOCUMENTS, prefix="documents/")]


async def _edit_stem(engine: AsyncEngine, question_id: UUID, stem: str) -> None:
    async with AsyncSession(engine) as other, other.begin():
        await other.execute(update(Question).where(Question.id == question_id).values(stem=stem))


async def _assert_untouched(engine: AsyncEngine, seeded: _Seeded) -> None:
    """失败的采用什么都没留下：没有合成文档、没有新题，运行与候选仍在等待教师处理。"""
    async with AsyncSession(engine) as session:
        generated = (
            await session.execute(
                select(func.count())
                .select_from(Document)
                .where(Document.tenant_id == seeded.tenant_id, Document.mime_type == GENERATED_DOCUMENT_MIME)
            )
        ).scalar_one()
        questions = (
            await session.execute(
                select(func.count()).select_from(Question).where(Question.tenant_id == seeded.tenant_id)
            )
        ).scalar_one()
        run = (
            await session.execute(select(VariationRun).where(VariationRun.id == seeded.run_id))
        ).scalar_one()
        statuses = (
            await session.execute(
                select(VariationCandidate.status)
                .where(VariationCandidate.run_id == seeded.run_id)
                .order_by(VariationCandidate.ordinal)
            )
        ).scalars()
        candidate_statuses = list(statuses)
    assert generated == 0
    assert questions == 1
    assert run.status is VariationRunStatus.AWAITING_TEACHER
    assert candidate_statuses == [VariationCandidateStatus.AWAITING_TEACHER] * 2


async def test_checkpoint_three_rejects_a_source_edited_after_generation(
    committed_engine: AsyncEngine, committed_tenant: CommittedTenantFactory
) -> None:
    tenant = await committed_tenant.tenant()
    seeded = await _seed_run(committed_engine, tenant.id)
    await _edit_stem(committed_engine, seeded.question_id, "改过的题干内容")
    storage = InMemoryStorage()

    async with AsyncSession(committed_engine, expire_on_commit=False) as session:
        with pytest.raises(SourceChangedError):
            await accept_variation_candidates(
                session,
                ctx=_ctx(tenant.id),
                storage=storage,
                run_id=seeded.run_id,
                candidate_ids=seeded.candidate_ids,
            )

    await _assert_untouched(committed_engine, seeded)
    assert await _objects(storage) == []


async def test_source_edited_right_before_the_lock_leaves_no_orphan_png(
    committed_engine: AsyncEngine, committed_tenant: CommittedTenantFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    """预检通过、两张 PNG 已写好，锁原题之前另一个连接改了题干 → 锁内重算不一致 → 回滚 + 删 PNG。"""
    tenant = await committed_tenant.tenant()
    seeded = await _seed_run(committed_engine, tenant.id)
    storage = InMemoryStorage()
    # 服务模块按名调用它（``from ... import``），打桩打在服务模块的这个名字上；真实现从来源模块取。
    real_load = load_variation_source
    written_before_lock: list[list[str]] = []

    async def _edit_then_lock(
        session: AsyncSession, *, tenant_id: UUID, question_id: UUID, lock: bool = False, **kwargs: Any
    ) -> Any:
        if lock:
            written_before_lock.append(await _objects(storage))
            await _edit_stem(committed_engine, question_id, "锁之前被改的题干")
        return await real_load(session, tenant_id=tenant_id, question_id=question_id, lock=lock, **kwargs)

    monkeypatch.setattr(variation_service, "load_variation_source", _edit_then_lock)

    async with AsyncSession(committed_engine, expire_on_commit=False) as session:
        with pytest.raises(SourceChangedError, match="采用前"):
            await accept_variation_candidates(
                session,
                ctx=_ctx(tenant.id),
                storage=storage,
                run_id=seeded.run_id,
                candidate_ids=seeded.candidate_ids,
            )

    assert len(written_before_lock) == 1 and len(written_before_lock[0]) == 2
    assert await _objects(storage) == []
    await _assert_untouched(committed_engine, seeded)


class _InjectedInsertError(Exception):
    pass


@contextmanager
def _failing_question_inserts(engine: AsyncEngine) -> Iterator[list[str]]:
    """``INSERT INTO questions`` 抛错（engine 级 ``before_cursor_execute`` 打桩）；产出被拦下的语句开头。"""
    intercepted: list[str] = []

    def _fail(*args: Any) -> None:
        statement = args[2]
        if _QUESTION_INSERT.match(statement):
            intercepted.append(statement[:40])
            raise _InjectedInsertError(statement[:40])

    event.listen(engine.sync_engine, "before_cursor_execute", _fail)
    try:
        yield intercepted
    finally:
        event.remove(engine.sync_engine, "before_cursor_execute", _fail)


async def test_failed_insert_inside_the_transaction_leaves_no_orphan_png(
    committed_engine: AsyncEngine, committed_tenant: CommittedTenantFactory
) -> None:
    tenant = await committed_tenant.tenant()
    seeded = await _seed_run(committed_engine, tenant.id)
    storage = InMemoryStorage()

    with _failing_question_inserts(committed_engine) as intercepted:
        async with AsyncSession(committed_engine, expire_on_commit=False) as session:
            with pytest.raises(_InjectedInsertError):
                await accept_variation_candidates(
                    session,
                    ctx=_ctx(tenant.id),
                    storage=storage,
                    run_id=seeded.run_id,
                    candidate_ids=seeded.candidate_ids,
                )

    # 拦下的是事务里的第一条题目插入（合成文档与节已经插过、随回滚一起撤销）。
    assert len(intercepted) == 1
    assert await _objects(storage) == []
    await _assert_untouched(committed_engine, seeded)


class _DeleteSourceAfterPutStorage(InMemoryStorage):
    """PNG 写完（预检已过、还没锁运行）就用另一个连接删掉原题——真实外键 ``SET NULL`` 置空运行的原题。"""

    def __init__(self, engine: AsyncEngine, question_id: UUID) -> None:
        super().__init__()
        self._engine = engine
        self._question_id = question_id

    async def put_bytes(self, key: str, data: bytes, *, bucket: Bucket, content_type: str) -> ObjectStat:
        stat = await super().put_bytes(key, data, bucket=bucket, content_type=content_type)
        async with AsyncSession(self._engine) as other, other.begin():
            await other.execute(delete(Question).where(Question.id == self._question_id))
        return stat


async def test_source_deleted_between_the_pre_check_and_the_lock_is_source_changed(
    committed_engine: AsyncEngine, committed_tenant: CommittedTenantFactory
) -> None:
    tenant = await committed_tenant.tenant()
    seeded = await _seed_run(committed_engine, tenant.id)
    storage = _DeleteSourceAfterPutStorage(committed_engine, seeded.question_id)

    async with AsyncSession(committed_engine, expire_on_commit=False) as session:
        with pytest.raises(SourceChangedError, match="原题已不存在"):
            await accept_variation_candidates(
                session,
                ctx=_ctx(tenant.id),
                storage=storage,
                run_id=seeded.run_id,
                candidate_ids=seeded.candidate_ids,
            )

    assert await _objects(storage) == []
    async with AsyncSession(committed_engine) as session:
        run = (
            await session.execute(select(VariationRun).where(VariationRun.id == seeded.run_id))
        ).scalar_one()
        generated = (
            await session.execute(
                select(func.count())
                .select_from(Document)
                .where(Document.tenant_id == tenant.id, Document.mime_type == GENERATED_DOCUMENT_MIME)
            )
        ).scalar_one()
    assert run.source_question_id is None
    assert run.status is VariationRunStatus.AWAITING_TEACHER
    assert generated == 0


class _RendezvousStorage(InMemoryStorage):
    """``put_bytes`` 写完之后等另一个请求也写完——两边都越过了非锁预检、都还没锁运行。"""

    def __init__(self, barrier: asyncio.Barrier) -> None:
        super().__init__()
        self._barrier = barrier

    async def put_bytes(self, key: str, data: bytes, *, bucket: Bucket, content_type: str) -> ObjectStat:
        stat = await super().put_bytes(key, data, bucket=bucket, content_type=content_type)
        async with asyncio.timeout(_TIMEOUT_SECONDS):
            await self._barrier.wait()
        return stat


async def test_concurrent_accepts_of_the_same_run_let_exactly_one_win(
    committed_engine: AsyncEngine, committed_tenant: CommittedTenantFactory
) -> None:
    tenant = await committed_tenant.tenant()
    seeded = await _seed_run(committed_engine, tenant.id)
    storage = _RendezvousStorage(asyncio.Barrier(2))
    first = seeded.candidate_ids[0]

    async def _accept() -> Any:
        async with AsyncSession(committed_engine, expire_on_commit=False) as session:
            try:
                return await accept_variation_candidates(
                    session, ctx=_ctx(tenant.id), storage=storage, run_id=seeded.run_id, candidate_ids=[first]
                )
            except Exception as exc:
                return exc

    results = await asyncio.wait_for(asyncio.gather(_accept(), _accept()), _TIMEOUT_SECONDS)

    winners = [result for result in results if not isinstance(result, BaseException)]
    losers = [result for result in results if isinstance(result, BaseException)]
    assert len(winners) == 1, f"应当恰好一个成功：{results!r}"
    assert len(losers) == 1 and isinstance(losers[0], VariationRunStateConflictError), f"{results!r}"
    assert losers[0].extra["status"] == VariationRunStatus.COMPLETE.value
    run, question_ids = winners[0]
    assert run.status is VariationRunStatus.COMPLETE
    assert len(question_ids) == 1
    promoted_id = question_ids[0]

    async with AsyncSession(committed_engine) as session:
        documents = (
            (
                await session.execute(
                    select(Document).where(
                        Document.tenant_id == tenant.id, Document.mime_type == GENERATED_DOCUMENT_MIME
                    )
                )
            )
            .scalars()
            .all()
        )
        promoted = (await session.execute(select(Question).where(Question.id == promoted_id))).scalar_one()
        total = (
            await session.execute(
                select(func.count()).select_from(Question).where(Question.tenant_id == tenant.id)
            )
        ).scalar_one()
        assets = (
            (await session.execute(select(QuestionAsset).where(QuestionAsset.question_id == promoted_id)))
            .scalars()
            .all()
        )
        tags = (
            await session.execute(
                select(Tag.name, QuestionTag.source)
                .join(QuestionTag, QuestionTag.tag_id == Tag.id)
                .where(QuestionTag.question_id == promoted_id)
            )
        ).all()
        statuses = list(
            (
                await session.execute(
                    select(VariationCandidate.status)
                    .where(VariationCandidate.run_id == seeded.run_id)
                    .order_by(VariationCandidate.ordinal)
                )
            ).scalars()
        )

    assert len(documents) == 1
    document = documents[0]
    assert (document.status, document.page_count, document.name) == (
        DocumentStatus.COMPLETE,
        0,
        "AI 变式 · 采用测试试卷",
    )
    assert document.source_removed_at is not None and document.source_region == "浙江"
    assert total == 2
    assert promoted.document_id == document.id
    assert promoted.status is QuestionStatus.APPROVED and promoted.needs_human_review is False
    assert promoted.confidence == pytest.approx(0.9)
    assert promoted.parent_question_id == seeded.question_id
    assert promoted.variation_kind == "similar:改变数值"
    assert promoted.fingerprint is None and promoted.merge_group_id is None
    assert [tuple(row) for row in tags] == [(_CATALOG_TAG, TagSource.AI)]
    key = generated_key(document.id, promoted_id)
    assert [(asset.kind, asset.crop_key, asset.source_key) for asset in assets] == [
        (AssetKind.FIGURE, key, key)
    ]
    # 输家写过的 PNG 已删掉，只剩赢家那一张。
    assert await _objects(storage) == [key]
    assert statuses == [VariationCandidateStatus.ACCEPTED, VariationCandidateStatus.REJECTED]
