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

import asyncio
import json
from collections.abc import AsyncGenerator
from datetime import timedelta
from typing import Any, cast
from uuid import uuid4

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sse_starlette import ServerSentEvent

import jianti_api.sse as sse_module
from jianti_adapters.db.enums import DocumentJobStatus
from jianti_adapters.db.models.ingestion import Document, DocumentJob, ExtractionRun, Page
from jianti_adapters.queue.events import ProgressEvent
from jianti_adapters.queue.progress import ProgressBus
from jianti_api.deps import progress_bus, task_queue
from jianti_api.main import app
from jianti_api.routers.documents import _document_progress_payload, _load_document_snapshot
from jianti_api.sse import iter_progress_events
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


async def test_queue_document_extraction_persists_text_parse_result(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
    fake_task_queue: FakeTaskQueue,
) -> None:
    """08b：路径 A 的完整解析结果随入队一起提交，写进 documents.text_parse_result——

    worker 端 `assemble_extraction_request()` 据此判断要不要走双路。
    """
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    text_parse_result = {
        "source": "text",
        "sections": [{"ordinal": 1, "label": "英语部分", "isQuestionSection": True}],
        "questions": [
            {
                "sectionLabel": "英语部分",
                "number": "1",
                "type": "single",
                "stem": "示例题干",
                "pageNumber": 1,
                "confidence": 1.0,
            }
        ],
    }
    response = await client.post(
        f"/documents/{seeded_questions.document.id}/queue",
        headers=_auth_headers(token),
        json={"textParseResult": text_parse_result},
    )
    assert response.status_code == 202

    async with session_factory() as session:
        document = await session.get(Document, seeded_questions.document.id)
        assert document is not None
        assert document.text_parse_result == text_parse_result


async def test_queue_document_extraction_without_text_parse_result_leaves_it_none(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
    fake_task_queue: FakeTaskQueue,
) -> None:
    """省略这个字段就是没有路径 A 结果——管道恒走 vision_single，与阶段 08 现状一致。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/documents/{seeded_questions.document.id}/queue", headers=_auth_headers(token), json={}
    )
    assert response.status_code == 202

    async with session_factory() as session:
        document = await session.get(Document, seeded_questions.document.id)
        assert document is not None
        assert document.text_parse_result is None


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


async def test_queue_multi_page_document_creates_per_page_extraction_run_placeholders(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """终审复核 deferred minor 11：本阶段代价最高的那个 bug（多页文档必须有逐页

    ``extraction_runs`` 占位行才走得到 ``review_ready``，T15 修复轮 1 的 CRITICAL 修复）
    在 HTTP 这一层此前**零覆盖**——这批测试的种子数据清一色是单页文档，
    ``enqueue_document_extraction`` 里写 ``extraction_runs`` 的那段循环一次都没跑过，
    而 ``tests/api/conftest.py`` 的 SQLite 建表清单当时也没有这张表（真要写这条测试，
    报出来的会是一句 ``no such table``）。这条测试同时钉住两件事：表在建表清单里，
    以及占位行确实是"第 2..N 页，不含第 1 页"。

    第 1 页的行由 ``activate_run()`` 独占插入（它的 ``ON CONFLICT DO UPDATE`` 前提就是
    "第一次真正激活走自己的 INSERT 分支"），所以这里断言的是恰好 ``[2, 3]``——不是
    ``[1, 2, 3]``。
    """
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    async with session_factory() as session:
        document = Document(
            tenant_id=seeded_teacher.home_tenant.id,
            name="三页试卷",
            mime_type="application/pdf",
            page_count=3,
            created_by=seeded_teacher.user.id,  # 终审 C1：原卷只对上传者可见
        )
        session.add(document)
        await session.flush()
        session.add_all(
            [
                Page(
                    tenant_id=seeded_teacher.home_tenant.id,
                    document_id=document.id,
                    page_number=n,
                    storage_key=f"t/{seeded_teacher.home_tenant.id}/documents/{document.id}/pages/{n}.jpg",
                    width=800,
                    height=1200,
                )
                for n in (1, 2, 3)
            ]
        )
        await session.commit()
        document_id = document.id

    response = await client.post(f"/documents/{document_id}/queue", headers=_auth_headers(token), json={})
    assert response.status_code == 202

    async with session_factory() as session:
        page_numbers = (
            await session.execute(
                select(ExtractionRun.page_number).where(ExtractionRun.document_id == document_id)
            )
        ).scalars().all()

    assert sorted(n for n in page_numbers if n is not None) == [2, 3]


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
# 下面这一条是那批测试够不到的一环：它走**真实**的取数接线（_load_document_snapshot +
# _document_progress_payload，也就是路由内部 _fetch_snapshot 闭包实际调用的两个函数），
# 对着真实的 DB 状态变化断言降级轮询确实会发新快照。


async def test_degraded_polling_emits_on_db_change_through_real_snapshot_wiring(
    monkeypatch: pytest.MonkeyPatch,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
    patch_session_scope: None,
) -> None:
    """终审复核 Important 1 的端到端回归：Redis **整体**不可达（``current_seq()`` 也抛），

    数据库状态真的变了，降级轮询必须发出一条新的 snapshot。

    这里刻意不用 ``tests/api/test_sse.py`` 那种手写的 ``fetch_snapshot``——原来的 bug
    恰恰活在"真实取数函数在 Redis 挂掉时把 seq 退化成 0"这一环上，只有把
    ``_load_document_snapshot`` 本身接进来才测得到：手写的假取数函数可以随便让 seq
    前进，真实接线不能。
    """
    monkeypatch.setattr(sse_module, "DEGRADED_POLL_SECONDS", 0.01)
    monkeypatch.setattr(sse_module, "RESUBSCRIBE_RETRY_SECONDS", 0.05)

    document_id = seeded_questions.document.id
    tenant_id = seeded_teacher.home_tenant.id
    async with session_factory() as session:
        session.add(
            DocumentJob(
                document_id=document_id,
                tenant_id=tenant_id,
                status=DocumentJobStatus.QUEUED,
                stream_phase="queued",
                stream_message="排队中",
                queued_at=now(),
                updated_at=now(),
            )
        )
        await session.commit()

    bus = FakeProgressBus(fail=True)

    async def _fetch_snapshot() -> tuple[int, dict[str, Any]]:
        """与 ``stream_document_events`` 内部那个闭包逐字一致的两行。"""
        snapshot = await _load_document_snapshot(cast("ProgressBus", bus), tenant_id, document_id)
        return snapshot.seq, _document_progress_payload(snapshot)

    gen = iter_progress_events(
        cast("ProgressBus", bus), tenant_id, document_id, after_seq=0, fetch_snapshot=_fetch_snapshot
    )
    try:
        first = await asyncio.wait_for(gen.__anext__(), 5.0)
        assert first.event == "snapshot"
        assert json.loads(str(first.data))["phase"] == "queued"
        # Redis 真的不可达：current_seq() 抛异常 → 退化成 seq=0。
        assert json.loads(str(first.data))["seq"] == 0

        # 只改 stream_* 与 question_total，不碰 status/lease_*：内存 SQLite 读回来的
        # datetime 是 naive 的，而 load_snapshot() 会拿 lease_expires_at 跟 tz-aware 的
        # now() 比大小（真实 Postgres 两边都是 aware，不存在这个问题）——这是测试替身的
        # 局限，跟本条断言要证明的东西无关，绕开即可。
        async with session_factory() as session:
            row = await session.get(DocumentJob, document_id)
            assert row is not None
            row.stream_phase = "receiving"
            row.stream_message = "已识别 3 题"
            row.question_total = 10
            row.updated_at = now()
            await session.commit()

        second = await asyncio.wait_for(gen.__anext__(), 5.0)
    finally:
        # 同 tests/api/test_sse.py::_collect 的 cast 手法：声明返回类型是
        # AsyncIterator，运行时永远是一个真正的异步生成器，有 aclose()。
        await cast("AsyncGenerator[ServerSentEvent, None]", gen).aclose()

    assert second.event == "snapshot"
    payload = json.loads(str(second.data))
    assert payload["phase"] == "receiving"
    assert payload["message"] == "已识别 3 题"
    assert payload["questionTotal"] == 10
    # seq 仍然是 0（Redis 还是不可达）——发这条事件靠的是 payload 变化，不是 seq。
    assert payload["seq"] == 0
    assert second.id == "0"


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
