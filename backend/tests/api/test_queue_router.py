"""``/queue``：队列总览、暂停/恢复、并发上限、队列总览 SSE。docs/rebuild/08 stage 08 T15。

**为什么 pause/resume 两个测试打的是假实现而不是真实的
``jianti_adapters.queue.circuit.pause_tenant``/``resume_tenant``**：那两个函数（Task 11，
已提交、已有 ``tests/integration/test_dispatch.py`` 覆盖）内部调用
``jianti_adapters.queue.maintenance.park_paused_tenants``/直接跑一段
``UPDATE ... FROM candidates ... FOR UPDATE SKIP LOCKED`` 的裸 SQL——这是 PostgreSQL 专属
语法（CTE 内的 ``FOR UPDATE``），SQLite 编译不出来（实测 ``sqlite3.OperationalError:
near "FOR": syntax error``）。这与 ``tests/api/conftest.py`` 模块 docstring 里
"写路径不在这里测……那部分测试留给 tests/integration/ 打真实 Postgres" 是同一条已经
存在的约束，不是这批测试新引入的——这里只验证**这条路由自己的接线**（鉴权、参数传递、
响应形状、把 ``pause_tenant``/``resume_tenant`` 的返回值与 ``tenant_settings`` 的状态
正确地组合进 ``QueueActionResult``），真正的批量归位 SQL 正确性由已经存在的
``tests/integration/test_dispatch.py`` 负责。
"""

from __future__ import annotations

from datetime import datetime
from uuid import UUID

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import DocumentJobStatus
from jianti_adapters.db.models.billing import TenantSettings
from jianti_adapters.db.models.ingestion import DocumentJob
from jianti_api.deps import progress_bus
from jianti_api.main import app
from jianti_api.routers import queue as queue_router
from jianti_core.time import now
from tests.api._fake_progress import FakeProgressBus
from tests.api._sse_test_utils import parse_sse
from tests.api.conftest import MintTokenFn, SeededQuestions, SeededTeacher


def _auth_headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def _seed_job(
    session_factory: async_sessionmaker[AsyncSession],
    *,
    tenant_id: UUID,
    document_id: UUID,
    status: DocumentJobStatus,
) -> None:
    async with session_factory() as session:
        session.add(
            DocumentJob(
                document_id=document_id,
                tenant_id=tenant_id,
                status=status,
                queued_at=now(),
                updated_at=now(),
            )
        )
        await session.commit()


async def _fake_pause_tenant(
    session: AsyncSession, tenant_id: UUID, *, reason: str, now: datetime
) -> int:
    """替身：只落 ``tenant_settings`` 的状态位，不跑 Task 11 的批量归位裸 SQL
    （见模块 docstring）。"""
    row = await session.get(TenantSettings, tenant_id)
    if row is None:
        row = TenantSettings(tenant_id=tenant_id)
        session.add(row)
    row.extraction_paused = True
    row.extraction_pause_reason = reason
    row.extraction_paused_at = now
    row.extraction_failure_streak = 0
    row.updated_at = now
    await session.flush()
    return 0


async def _fake_resume_tenant(session: AsyncSession, tenant_id: UUID, *, now: datetime) -> int:
    row = await session.get(TenantSettings, tenant_id)
    if row is not None:
        row.extraction_paused = False
        row.extraction_pause_reason = None
        row.extraction_paused_at = None
        row.extraction_failure_streak = 0
        row.updated_at = now
        await session.flush()
    return 0


@pytest.fixture(autouse=True)
def _patch_circuit_functions(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(queue_router, "pause_tenant", _fake_pause_tenant)
    monkeypatch.setattr(queue_router, "resume_tenant", _fake_resume_tenant)
    yield


# ── GET /queue ───────────────────────────────────────────────────────────


async def test_get_extraction_queue_returns_counts_by_status(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    await _seed_job(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        document_id=seeded_questions.document.id,
        status=DocumentJobStatus.QUEUED,
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get("/queue", headers=_auth_headers(token))
    assert response.status_code == 200
    body = response.json()
    assert body["counts"]["queued"] == 1
    assert body["total"] == 1
    assert body["paused"] is False
    assert body["concurrency"] >= 1


async def test_get_extraction_queue_excludes_other_tenants(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    await _seed_job(
        session_factory,
        tenant_id=seeded_teacher.other_tenant.id,
        document_id=seeded_questions.other_document.id,
        status=DocumentJobStatus.QUEUED,
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get("/queue", headers=_auth_headers(token))
    assert response.status_code == 200
    assert response.json()["total"] == 0


async def test_get_extraction_queue_without_token_is_unauthenticated(client: AsyncClient) -> None:
    response = await client.get("/queue")
    assert response.status_code == 401


# ── POST /queue/pause, /queue/resume ────────────────────────────────────


async def test_pause_then_resume_extraction_queue_reflected_in_overview(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    paused = await client.post("/queue/pause", headers=_auth_headers(token), json={"reason": "手动测试"})
    assert paused.status_code == 200
    assert paused.json()["overview"]["paused"] is True
    assert paused.json()["overview"]["pauseReason"] == "手动测试"

    overview_after_pause = await client.get("/queue", headers=_auth_headers(token))
    assert overview_after_pause.json()["paused"] is True

    resumed = await client.post("/queue/resume", headers=_auth_headers(token), json={})
    assert resumed.status_code == 200
    assert resumed.json()["overview"]["paused"] is False

    overview_after_resume = await client.get("/queue", headers=_auth_headers(token))
    assert overview_after_resume.json()["paused"] is False


async def test_pause_extraction_queue_defaults_reason_when_omitted(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post("/queue/pause", headers=_auth_headers(token), json={})
    assert response.status_code == 200
    assert response.json()["overview"]["pauseReason"] == queue_router._DEFAULT_PAUSE_REASON


# ── PUT /queue/concurrency ───────────────────────────────────────────────


@pytest.mark.parametrize("concurrency", [1, 2, 50, 100])
async def test_set_extraction_concurrency_accepts_valid_range(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, concurrency: int
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.put(
        "/queue/concurrency", headers=_auth_headers(token), json={"concurrency": concurrency}
    )
    assert response.status_code == 200
    assert response.json()["concurrency"] == concurrency

    overview = await client.get("/queue", headers=_auth_headers(token))
    assert overview.json()["concurrency"] == concurrency


@pytest.mark.parametrize("concurrency", [0, -1, 101, 1000])
async def test_set_extraction_concurrency_rejects_out_of_range(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, concurrency: int
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.put(
        "/queue/concurrency", headers=_auth_headers(token), json={"concurrency": concurrency}
    )
    assert response.status_code == 422


# ── GET /queue/events (SSE) ──────────────────────────────────────────────


async def test_stream_queue_events_emits_snapshot_first(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, patch_session_scope: None
) -> None:
    fake_bus = FakeProgressBus(events=[], hang_after_events=False)
    app.dependency_overrides[progress_bus] = lambda: fake_bus
    try:
        token = mint_token(sub=seeded_teacher.user.casdoor_id)
        response = await client.get("/queue/events", headers=_auth_headers(token))
    finally:
        app.dependency_overrides.pop(progress_bus, None)

    assert response.status_code == 200
    assert "text/event-stream" in response.headers["content-type"]
    assert response.headers["cache-control"] == "no-cache"
    assert response.headers["x-accel-buffering"] == "no"

    events = parse_sse(response.text)
    assert events, "至少要有一条 snapshot 事件"
    assert events[0]["event"] == "snapshot"


async def test_stream_queue_events_without_token_is_unauthenticated(client: AsyncClient) -> None:
    response = await client.get("/queue/events")
    assert response.status_code == 401
