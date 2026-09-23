"""``/documents/{id}/queue``、``/documents/{id}/events``（SSE）、``/documents/{id}/progress``

（降级轮询）。docs/rebuild/08 stage 08 T15。

SSE 测试的关键约束：这批测试用的 ``httpx.ASGITransport``（见 ``tests/api/conftest.py``）
在返回 ``Response`` 之前会把 ``await self.app(scope, receive, send)`` 完整跑到底——它不支持
"边收边读、读够几行就提前断开"的增量消费。这意味着任何一条会真的活成"无限流"的 SSE 响应
在这套测试夹具下永远拿不到——所以这里的 ``FakeProgressBus`` 一律配置成
``hang_after_events=False``：重放完固定的事件序列之后**干净返回**，触发
``jianti_api.sse.iter_progress_events`` "订阅源自己结束就结束整条流"的分支（见该模块
docstring），让整个 HTTP 响应在有限时间内自然完工，可以用普通的 ``client.get()`` 读取
完整响应体来断言。
"""

from __future__ import annotations

import json
from datetime import timedelta
from uuid import uuid4

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import DocumentJobStatus
from jianti_adapters.db.models.ingestion import DocumentJob
from jianti_adapters.queue.events import ProgressEvent
from jianti_api.deps import progress_bus, task_queue
from jianti_api.main import app
from jianti_core.time import now
from tests.api._fake_progress import FakeProgressBus, FakeTaskQueue
from tests.api._sse_test_utils import parse_sse
from tests.api.conftest import MintTokenFn, SeededQuestions, SeededTeacher


def _auth_headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture
def fake_task_queue() -> FakeTaskQueue:
    return FakeTaskQueue()


@pytest.fixture(autouse=True)
def _override_task_queue(fake_task_queue: FakeTaskQueue):
    app.dependency_overrides[task_queue] = lambda: fake_task_queue
    yield
    app.dependency_overrides.pop(task_queue, None)


def _override_progress_bus(bus: FakeProgressBus):
    app.dependency_overrides[progress_bus] = lambda: bus


def _clear_progress_bus() -> None:
    app.dependency_overrides.pop(progress_bus, None)


# ── POST /documents/{id}/queue ──────────────────────────────────────────────


async def test_queue_document_extraction_returns_202_and_creates_job(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
    fake_task_queue: FakeTaskQueue,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/documents/{seeded_questions.document.id}/queue", headers=_auth_headers(token), json={}
    )
    assert response.status_code == 202
    body = response.json()
    assert body["documentId"] == str(seeded_questions.document.id)
    assert body["queued"] is True
    assert len(fake_task_queue.calls) == 1
    assert fake_task_queue.calls[0][:2] == (seeded_teacher.home_tenant.id, seeded_questions.document.id)

    async with session_factory() as session:
        row = await session.get(DocumentJob, seeded_questions.document.id)
        assert row is not None
        assert row.status == DocumentJobStatus.QUEUED
        assert row.tenant_id == seeded_teacher.home_tenant.id


async def test_queue_document_extraction_is_idempotent(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """连续两次入队必须是幂等的——不能覆盖一个可能已经在 ``processing`` 的任务。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    first = await client.post(
        f"/documents/{seeded_questions.document.id}/queue", headers=_auth_headers(token), json={}
    )
    assert first.status_code == 202

    # 模拟 worker 已经领取了这个任务——第二次"手滑点击"不能把它冲回 queued。
    async with session_factory() as session:
        row = await session.get(DocumentJob, seeded_questions.document.id)
        assert row is not None
        row.status = DocumentJobStatus.PROCESSING
        row.lease_owner = "worker-1"
        row.lease_expires_at = now() + timedelta(seconds=90)
        await session.commit()

    second = await client.post(
        f"/documents/{seeded_questions.document.id}/queue", headers=_auth_headers(token), json={}
    )
    assert second.status_code == 202

    async with session_factory() as session:
        rows = (
            await session.execute(
                select(DocumentJob).where(DocumentJob.document_id == seeded_questions.document.id)
            )
        ).scalars().all()
        assert len(rows) == 1
        assert rows[0].status == DocumentJobStatus.PROCESSING


async def test_queue_document_extraction_cross_tenant_is_not_found(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    fake_task_queue: FakeTaskQueue,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/documents/{seeded_questions.other_document.id}/queue", headers=_auth_headers(token), json={}
    )
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"
    assert fake_task_queue.calls == []


async def test_queue_document_extraction_missing_document_is_not_found(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(f"/documents/{uuid4()}/queue", headers=_auth_headers(token), json={})
    assert response.status_code == 404


# ── GET /documents/{id}/events (SSE) ────────────────────────────────────────


async def test_stream_document_events_cross_tenant_is_not_found_before_stream_opens(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    """跨租户必须在**打开流之前**就 404——不能先发 200 + SSE 头再断流。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(
        f"/documents/{seeded_questions.other_document.id}/events", headers=_auth_headers(token)
    )
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"
    assert "text/event-stream" not in response.headers.get("content-type", "")


async def test_stream_document_events_without_job_is_not_found(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    """文档存在但从未提交过识题任务——也必须是流打开之前的 404，不是流建立后的异常。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(
        f"/documents/{seeded_questions.document.id}/events", headers=_auth_headers(token)
    )
    assert response.status_code == 404


async def test_stream_document_events_emits_snapshot_first(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
    patch_session_scope: None,
) -> None:
    document_id = seeded_questions.document.id
    async with session_factory() as session:
        session.add(
            DocumentJob(
                document_id=document_id,
                tenant_id=seeded_teacher.home_tenant.id,
                status=DocumentJobStatus.QUEUED,
                queued_at=now(),
                updated_at=now(),
            )
        )
        await session.commit()

    fake_bus = FakeProgressBus(events=[], hang_after_events=False)
    _override_progress_bus(fake_bus)
    try:
        token = mint_token(sub=seeded_teacher.user.casdoor_id)
        response = await client.get(f"/documents/{document_id}/events", headers=_auth_headers(token))
    finally:
        _clear_progress_bus()

    assert response.status_code == 200
    assert "text/event-stream" in response.headers["content-type"]
    assert response.headers["cache-control"] == "no-cache"
    assert response.headers["x-accel-buffering"] == "no"

    events = parse_sse(response.text)
    assert events, "至少要有一条 snapshot 事件"
    assert events[0]["event"] == "snapshot"
    snapshot_payload = json.loads(events[0]["data"])
    assert snapshot_payload["documentId"] == str(document_id)
    assert snapshot_payload["jobStatus"] == "queued"


async def test_stream_document_events_last_event_id_suppresses_replay(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
    patch_session_scope: None,
) -> None:
    document_id = seeded_questions.document.id
    tenant_id = seeded_teacher.home_tenant.id
    async with session_factory() as session:
        session.add(
            DocumentJob(
                document_id=document_id,
                tenant_id=tenant_id,
                status=DocumentJobStatus.QUEUED,
                queued_at=now(),
                updated_at=now(),
            )
        )
        await session.commit()

    moment = now()

    def _event(seq: int, phase: str) -> ProgressEvent:
        return ProgressEvent(
            seq=seq, kind="phase", tenant_id=tenant_id, document_id=document_id, at=moment, phase=phase
        )

    replayed = [_event(1, "a"), _event(2, "b"), _event(3, "c")]
    fake_bus = FakeProgressBus(events=replayed, hang_after_events=False, seq=0)
    _override_progress_bus(fake_bus)
    try:
        token = mint_token(sub=seeded_teacher.user.casdoor_id)
        response = await client.get(
            f"/documents/{document_id}/events",
            headers={**_auth_headers(token), "Last-Event-ID": "2"},
        )
    finally:
        _clear_progress_bus()

    assert response.status_code == 200
    events = parse_sse(response.text)
    assert events[0]["event"] == "snapshot"
    forwarded = events[1:]
    # seq=1/2 必须被 Last-Event-ID=2 过滤掉，只剩 seq=3 那一条。
    assert len(forwarded) == 1
    assert forwarded[0]["id"] == "3"
    assert forwarded[0]["event"] == "phase"
    # 订阅调用本身也应该带上这个 after_seq（after_seq=max(seq0=0, last_event_id=2)=2）。
    assert fake_bus.subscribe_calls[0][2] == 2


# Redis 全程/中途不可达时的降级行为（不能 500）在 tests/api/test_sse.py 里直接调用
# jianti_api.sse.iter_progress_events() 断言——httpx 的 ASGITransport（见本文件模块
# docstring）会把整个响应体攒完才返回，没法在一条真的会持续轮询 10 秒+的 HTTP 请求上
# 做到"读几行就断开"，直接测生成器本身更快、更稳定，也不依赖被测代码之外的取消时序。


# ── GET /documents/{id}/progress ────────────────────────────────────────────


async def test_get_document_progress_returns_well_formed_response(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    queued = await client.post(
        f"/documents/{seeded_questions.document.id}/queue", headers=_auth_headers(token), json={}
    )
    assert queued.status_code == 202

    fake_bus = FakeProgressBus(seq=5)
    _override_progress_bus(fake_bus)
    try:
        response = await client.get(
            f"/documents/{seeded_questions.document.id}/progress", headers=_auth_headers(token)
        )
    finally:
        _clear_progress_bus()

    assert response.status_code == 200
    body = response.json()
    assert body["documentId"] == str(seeded_questions.document.id)
    assert body["jobStatus"] == "queued"
    assert body["seq"] == 5
    assert body["maxAttempts"] > 0


async def test_get_document_progress_cross_tenant_is_not_found(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(
        f"/documents/{seeded_questions.other_document.id}/progress", headers=_auth_headers(token)
    )
    assert response.status_code == 404


async def test_get_document_progress_without_job_is_not_found(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(
        f"/documents/{seeded_questions.document.id}/progress", headers=_auth_headers(token)
    )
    assert response.status_code == 404
