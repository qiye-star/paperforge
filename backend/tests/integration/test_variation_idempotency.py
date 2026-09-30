"""变式生成的幂等（docs/rebuild/11 §4.1，Task 9；规格验收命令 4）——真实 PostgreSQL 上才测得出的两件事：

1. **同键并发**：两个独立连接同时用同一个幂等键调用 ``start_variation_run``。api 测试跑在共享单连接的
   内存 SQLite 上，两个协程只会被物理串行化；这里用 ``committed_engine``（``NullPool``，每个 session 一条
   物理连接）。会合点放在「查过该键、还没插入」之间（包一层 ``main_question_id_for``），逼两边都越过重放
   判定、都去插入——这样测到的是唯一约束 ``(tenant_id, idempotency_key)`` + ``IntegrityError`` 回退那一支，
   而不是「后到的一方刚好看见先到的一方已经插好了」。模型是带 ``asyncio.Event`` 的慢假模型：赢家停在
   命题调用里，输家先走完 → 409（对方正在生成）；放行后赢家跑完 → ``awaiting_teacher``；再用同键重放 →
   缓存，模型调用次数不变。
2. **僵尸扫描的时间比较在 ``timestamptz`` 上正确**（R4）：把会话时区设成 ``Asia/Shanghai``，16 分钟前的
   运行被扫、14 分钟前的不扫——绑定参数若是个不带时区的时间，会被按会话时区解释、差出 8 小时，两条断言
   必有一条失败。扫描同时把 ``error_code = variation_run_interrupted`` 合并进原有 ``result_json``。
3. **生成期间被轮询扫成 ``failed`` 的运行不会被复活**：赢家停在模型调用里时，另一条连接把它判成
   僵尸；放行后它的下一次写入带「还在跑」的条件、写不进去 → ``VariationRunStateConflictError``，运行
   保持 ``failed``。
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Iterator
from datetime import timedelta
from typing import Any
from uuid import UUID, uuid4

import pytest
from pydantic import SecretStr
from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession

from jianti_adapters.bank import variation_service
from jianti_adapters.bank.question_groups import main_question_id_for
from jianti_adapters.bank.variation_service import (
    STALE_RUN_ERROR,
    STALE_RUN_ERROR_CODE,
    StartVariationRequest,
    start_variation_run,
    sweep_stale_runs,
)
from jianti_adapters.db.enums import (
    DocumentStatus,
    QuestionStatus,
    QuestionType,
    QuestionVisibility,
    VariationDiagramMode,
    VariationQualityMode,
    VariationRunStatus,
)
from jianti_adapters.db.models.bank import Question, VariationCandidate, VariationRun
from jianti_adapters.db.models.billing import ModelProfile
from jianti_adapters.db.models.ingestion import Document, DocumentSection
from jianti_adapters.models.config import load_model_gateway_config
from jianti_adapters.models.secret_box import encrypt_secret
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_core.config import settings
from jianti_core.errors import IdempotencyConflictError, VariationRunStateConflictError
from jianti_core.time import now
from jianti_core.types import Role, TenantContext
from jianti_domains.bank.variations import VariationParams
from jianti_domains.model_calls import ModelCallRequest, ModelProfileScope, ModelProtocol, TokenUsage
from jianti_domains.ports import ModelCallResult, ModelDelta
from tests.integration._seed import SeedFactory
from tests.integration.conftest import CommittedTenantFactory

_TIMEOUT_SECONDS = 30


@pytest.fixture(autouse=True)
def _model_key_secret(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """``resolve_profile`` 要解密配置里的 key——加解密用同一个测试专用密钥。"""
    secret = SecretStr("integration-only-secret-32-chars")
    monkeypatch.setattr(settings, "model_key_encryption_secret", secret)
    load_model_gateway_config.cache_clear()
    yield
    load_model_gateway_config.cache_clear()


def _generation() -> ModelCallResult:
    variations = [
        {
            "type": "single",
            "stem": stem,
            "options": [{"key": "A", "content": "3"}, {"key": "B", "content": "4"}],
            "answer": "B",
            "analysis": "移项计算即可。",
            "tags": [],
            "changeNote": "改变数值",
        }
        for stem in ("已知 x + 2 = 6，求 x 的值是多少？", "已知 x + 5 = 9，求 x 的值是多少？")
    ]
    return ModelCallResult(
        text=json.dumps({"variations": variations}, ensure_ascii=False),
        usage=TokenUsage(),
        profile_id=uuid4(),
        model="m",
    )


class _GatedModel:
    """``complete()`` 先报到（``started``），再等测试放行（``release``）——赢家停在命题调用里。"""

    def __init__(self) -> None:
        self.started = asyncio.Event()
        self.release = asyncio.Event()
        self.calls: list[ModelCallRequest] = []

    async def stream(self, request: ModelCallRequest) -> AsyncIterator[ModelDelta]:  # pragma: no cover
        raise NotImplementedError
        yield ModelDelta(done=True)

    async def complete(self, request: ModelCallRequest) -> ModelCallResult:
        self.calls.append(request)
        self.started.set()
        await self.release.wait()
        return _generation()


async def _seed_source(engine: AsyncEngine, tenant_id: UUID) -> tuple[UUID, UUID]:
    """一道在题库里的原题 + 一条本租户的模型配置（提交落盘，别的连接看得见）。"""
    ciphertext, iv = encrypt_secret("sk-integration-test", load_model_gateway_config())
    async with AsyncSession(engine, expire_on_commit=False) as session, session.begin():
        document = Document(
            tenant_id=tenant_id,
            name="并发变式试卷",
            mime_type="application/pdf",
            status=DocumentStatus.COMPLETE,
            page_count=1,
            subject="数学",
            grade="初二",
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
        profile = ModelProfile(
            tenant_id=tenant_id,
            display_name="并发测试模型",
            provider=ModelProtocol.ANTHROPIC_MESSAGES,
            scope=ModelProfileScope.TENANT,
            base_url="https://example.com/v1",
            model="claude",
            api_key_ciphertext=ciphertext,
            api_key_iv=iv,
            api_key_mask="sk-***test",
            enabled=True,
            is_multimodal=True,
        )
        session.add_all([question, profile])
    return question.id, profile.id


def _quick_request(question_id: UUID, profile_id: UUID) -> StartVariationRequest:
    return StartVariationRequest(
        question_id=question_id,
        params=VariationParams(
            count=2,
            difficulty="similar",
            focus="",
            instructions="",
            quality_mode=VariationQualityMode.QUICK,
            diagram_mode=VariationDiagramMode.AUTO,
        ),
        idempotency_key=uuid4().hex,
        generator_profile_id=profile_id,
        reviewer_profile_id=None,
    )


async def test_concurrent_requests_with_the_same_key_run_the_workflow_exactly_once(
    committed_engine: AsyncEngine,
    committed_tenant: CommittedTenantFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tenant = await committed_tenant.tenant()
    question_id, profile_id = await _seed_source(committed_engine, tenant.id)
    model = _GatedModel()
    storage = InMemoryStorage()
    ctx = TenantContext(tenant_id=tenant.id, role=Role.TEACHER, user_id=None)
    request = _quick_request(question_id, profile_id)

    barrier = asyncio.Barrier(2)
    # 服务模块按名调用它（``from ... import``），打桩打在服务模块的这个名字上；真实现从来源模块取。
    real_main_question_id_for = main_question_id_for

    async def _rendezvous(session: AsyncSession, *, tenant_id: UUID, question_id: UUID) -> UUID | None:
        # 两边都已经查过该键（没有）才走到这里：会合之后都会去插入。
        async with asyncio.timeout(_TIMEOUT_SECONDS):
            await barrier.wait()
        return await real_main_question_id_for(session, tenant_id=tenant_id, question_id=question_id)

    monkeypatch.setattr(variation_service, "main_question_id_for", _rendezvous)

    async def _start() -> Any:
        async with AsyncSession(committed_engine, expire_on_commit=False) as session:
            try:
                return await start_variation_run(
                    session, ctx=ctx, model=model, storage=storage, request=request
                )
            except Exception as exc:
                return exc

    tasks = {asyncio.create_task(_start()), asyncio.create_task(_start())}
    done, pending = await asyncio.wait(tasks, timeout=_TIMEOUT_SECONDS, return_when=asyncio.FIRST_COMPLETED)
    assert len(done) == 1, "赢家应当停在模型调用里，只有输家先返回"
    loser = done.pop().result()
    assert isinstance(loser, IdempotencyConflictError), f"输家应是 409 进行中，实际：{loser!r}"
    assert loser.extra["status"] == VariationRunStatus.GENERATING.value

    # 赢家的运行已经提交，别的连接（前端轮询）读得到它的阶段。
    await asyncio.wait_for(model.started.wait(), _TIMEOUT_SECONDS)
    async with AsyncSession(committed_engine) as session:
        polled = (
            await session.execute(select(VariationRun).where(VariationRun.tenant_id == tenant.id))
        ).scalar_one()
    assert polled.status is VariationRunStatus.GENERATING
    assert [entry["stage"] for entry in (polled.result_json or {})["stage_history"]] == ["generating"]
    assert loser.extra["run_id"] == polled.id

    model.release.set()
    winner = await asyncio.wait_for(pending.pop(), _TIMEOUT_SECONDS)
    assert not isinstance(winner, BaseException), f"赢家应当跑完，实际：{winner!r}"
    run, cached = winner
    assert cached is False
    assert run.status is VariationRunStatus.AWAITING_TEACHER
    assert len(model.calls) == 1

    # 同键重放：缓存返回，不再调用模型（不重复计费）。
    monkeypatch.setattr(variation_service, "main_question_id_for", real_main_question_id_for)
    replay = await _start()
    assert not isinstance(replay, BaseException), f"重放应当命中缓存，实际：{replay!r}"
    replayed, replay_cached = replay
    assert replay_cached is True
    assert replayed.id == run.id
    assert len(model.calls) == 1

    async with AsyncSession(committed_engine) as session:
        runs = (
            await session.execute(
                select(func.count()).select_from(VariationRun).where(VariationRun.tenant_id == tenant.id)
            )
        ).scalar_one()
        candidates = (
            await session.execute(
                select(func.count())
                .select_from(VariationCandidate)
                .where(VariationCandidate.run_id == run.id)
            )
        ).scalar_one()
    assert runs == 1
    assert candidates == 2


async def test_zombie_sweep_compares_timestamptz_correctly(
    seed: SeedFactory, db_session: AsyncSession
) -> None:
    await db_session.execute(text("SET LOCAL TIME ZONE 'Asia/Shanghai'"))
    tenant = await seed.tenant()
    moment = now()

    def _run(key: str, status: VariationRunStatus, minutes_ago: int) -> VariationRun:
        stamp = moment - timedelta(minutes=minutes_ago)
        return VariationRun(
            tenant_id=tenant.id,
            source_snapshot_hash="0" * 64,
            idempotency_key=key,
            requested_count=1,
            difficulty="similar",
            status=status,
            result_json={"stage_history": [{"stage": "generating", "at": stamp.isoformat()}]},
            created_at=stamp,
            updated_at=stamp,
        )

    stale = _run("stale-run-key-00001", VariationRunStatus.GENERATING, 16)
    fresh = _run("fresh-run-key-00001", VariationRunStatus.REVIEWING, 14)
    parked = _run("parked-run-key-0001", VariationRunStatus.AWAITING_TEACHER, 60)
    db_session.add_all([stale, fresh, parked])
    await db_session.flush()

    assert await sweep_stale_runs(db_session, tenant_id=tenant.id) == 1

    rows = {
        row.idempotency_key: row
        for row in (
            await db_session.execute(
                select(VariationRun)
                .where(VariationRun.tenant_id == tenant.id)
                .execution_options(populate_existing=True)
            )
        ).scalars()
    }
    swept = rows[stale.idempotency_key]
    assert swept.status is VariationRunStatus.FAILED
    assert swept.error == STALE_RUN_ERROR
    assert swept.completed_at is not None
    assert (swept.result_json or {})["error_code"] == STALE_RUN_ERROR_CODE
    assert [entry["stage"] for entry in (swept.result_json or {})["stage_history"]] == ["generating"]
    assert rows[fresh.idempotency_key].status is VariationRunStatus.REVIEWING
    assert "error_code" not in (rows[fresh.idempotency_key].result_json or {})
    assert rows[parked.idempotency_key].status is VariationRunStatus.AWAITING_TEACHER


async def test_run_swept_by_a_poll_while_generating_is_not_resurrected(
    committed_engine: AsyncEngine, committed_tenant: CommittedTenantFactory
) -> None:
    tenant = await committed_tenant.tenant()
    question_id, profile_id = await _seed_source(committed_engine, tenant.id)
    model = _GatedModel()
    ctx = TenantContext(tenant_id=tenant.id, role=Role.TEACHER, user_id=None)
    request = _quick_request(question_id, profile_id)

    async def _start() -> Any:
        async with AsyncSession(committed_engine, expire_on_commit=False) as session:
            try:
                return await start_variation_run(
                    session, ctx=ctx, model=model, storage=InMemoryStorage(), request=request
                )
            except Exception as exc:
                return exc

    task = asyncio.create_task(_start())
    await asyncio.wait_for(model.started.wait(), _TIMEOUT_SECONDS)

    # 另一条连接（轮询的 GET）：这条运行已经 16 分钟没动静 → 扫成 failed 并提交。
    async with AsyncSession(committed_engine) as poller:
        await poller.execute(
            text("UPDATE variation_runs SET updated_at = :stamp WHERE idempotency_key = :key"),
            {"stamp": now() - timedelta(minutes=16), "key": request.idempotency_key},
        )
        swept = await sweep_stale_runs(poller, tenant_id=tenant.id, idempotency_key=request.idempotency_key)
        assert swept == 1
        await poller.commit()

    model.release.set()
    outcome = await asyncio.wait_for(task, _TIMEOUT_SECONDS)
    assert isinstance(outcome, VariationRunStateConflictError), f"应当拒绝复活，实际：{outcome!r}"
    assert outcome.extra["status"] == VariationRunStatus.FAILED.value

    async with AsyncSession(committed_engine) as session:
        run = (
            await session.execute(select(VariationRun).where(VariationRun.tenant_id == tenant.id))
        ).scalar_one()
        candidates = (
            await session.execute(
                select(func.count())
                .select_from(VariationCandidate)
                .where(VariationCandidate.run_id == run.id)
            )
        ).scalar_one()
    assert run.status is VariationRunStatus.FAILED
    assert run.error == STALE_RUN_ERROR
    assert (run.result_json or {})["error_code"] == STALE_RUN_ERROR_CODE
    assert candidates == 0

