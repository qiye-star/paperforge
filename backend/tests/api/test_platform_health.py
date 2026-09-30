"""``GET /platform/health``（阶段 14 B5）与 ``/healthz`` 的精确响应体。"""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Iterator
from datetime import timedelta
from typing import Any

import pytest
import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.admin import health as health_module
from jianti_adapters.db.enums import ModelProfileScope, ModelProtocol, ModelTestStatus
from jianti_adapters.db.models.billing import ModelProfile
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_api.deps import health_redis, storage
from jianti_api.main import app
from jianti_core.time import now
from jianti_core.types import PLATFORM_TENANT_ID
from tests.api.conftest import OPS_AUD, OPS_ORG, MintTokenFn

pytestmark = pytest.mark.usefixtures("patch_session_scope")


class FakeRedis:
    def __init__(self, *, ping_error: bool = False, heartbeats: bool = True) -> None:
        self.ping_error = ping_error
        self.heartbeats = heartbeats

    async def ping(self) -> bool:
        if self.ping_error:
            raise ConnectionError("redis://:s3cret@redis-internal.example:6379 refused")
        return True

    async def get(self, name: str) -> str | None:
        return "1" if self.heartbeats else None


class HangingStorage(InMemoryStorage):
    async def stat(self, key: str, *, bucket: Any) -> Any:
        await asyncio.sleep(10)


class BrokenStorage(InMemoryStorage):
    async def stat(self, key: str, *, bucket: Any) -> Any:
        raise RuntimeError("minio.internal.host:9000 access key AKIA123 denied")


def _ops(mint_token: MintTokenFn) -> dict[str, str]:
    token = mint_token(sub="u-ops-admin", organization=OPS_ORG, audience=OPS_AUD)
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture
def fake_redis() -> Iterator[FakeRedis]:
    fake = FakeRedis()
    app.dependency_overrides[health_redis] = lambda: fake
    yield fake
    app.dependency_overrides.pop(health_redis, None)


@pytest_asyncio.fixture(loop_scope="session")
async def platform_model(session_factory: async_sessionmaker[AsyncSession]) -> AsyncIterator[ModelProfile]:
    async with session_factory() as session:
        row = ModelProfile(
            tenant_id=PLATFORM_TENANT_ID,
            display_name="平台视觉模型",
            provider=ModelProtocol.ANTHROPIC_MESSAGES,
            scope=ModelProfileScope.PLATFORM,
            base_url="https://secret-gateway.example.com/v1",
            model="claude-x",
            enabled=True,
            last_test_status=ModelTestStatus.SUCCESS,
            last_tested_at=now(),
        )
        session.add(row)
        await session.commit()
        yield row


async def test_healthz_body_is_exactly_status_ok(client: AsyncClient) -> None:
    response = await client.get("/healthz")
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


async def test_business_token_gets_404(client: AsyncClient, mint_token: MintTokenFn) -> None:
    token = mint_token(organization="jianti-biz", audience="jianti-teacher")
    response = await client.get("/platform/health", headers={"Authorization": f"Bearer {token}"})
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_unauthenticated_is_401(client: AsyncClient) -> None:
    assert (await client.get("/platform/health")).status_code == 401


async def test_all_ok(
    client: AsyncClient, mint_token: MintTokenFn, fake_redis: FakeRedis, platform_model: ModelProfile
) -> None:
    response = await client.get("/platform/health", headers=_ops(mint_token))
    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "ok", body
    checks = body["checks"]
    assert set(checks) == {"database", "redis", "storage", "queue", "failedJobs", "disk", "models"}
    assert all(c["status"] == "ok" for c in checks.values())
    assert checks["database"]["latencyMs"] is not None
    assert checks["storage"]["metrics"]["buckets"] == 3
    q = checks["queue"]["metrics"]
    assert q["extractionPending"] == 0 and q["gradingPending"] == 0
    assert q["extractionWorkerAlive"] is True and q["gradingWorkerAlive"] is True
    assert q["circuitPausedTenants"] == 0
    assert checks["failedJobs"]["metrics"]["extractionFailed24h"] == 0
    assert checks["disk"]["metrics"]["freeBytes"] > 0
    item = checks["models"]["items"][0]
    assert item["displayName"] == "平台视觉模型" and item["stale"] is False
    assert item["lastTestStatus"] == "success"


async def test_redis_failure_degrades_but_other_checks_intact(
    client: AsyncClient, mint_token: MintTokenFn, fake_redis: FakeRedis
) -> None:
    fake_redis.ping_error = True
    response = await client.get("/platform/health", headers=_ops(mint_token))
    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "degraded"
    checks = body["checks"]
    assert checks["redis"]["status"] == "down"
    for name in ("database", "storage", "disk", "failedJobs"):
        assert checks[name]["status"] == "ok", name


async def test_storage_failure_is_isolated(
    client: AsyncClient, mint_token: MintTokenFn, fake_redis: FakeRedis
) -> None:
    app.dependency_overrides[storage] = lambda: BrokenStorage()
    try:
        response = await client.get("/platform/health", headers=_ops(mint_token))
    finally:
        app.dependency_overrides.pop(storage, None)
    body = response.json()
    assert body["status"] == "degraded"
    assert body["checks"]["storage"]["status"] == "down"
    assert body["checks"]["database"]["status"] == "ok"


async def test_timeout_marks_only_that_check_down(
    client: AsyncClient, mint_token: MintTokenFn, fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(health_module, "CHECK_TIMEOUT_SECONDS", 0.1)
    app.dependency_overrides[storage] = lambda: HangingStorage()
    try:
        response = await client.get("/platform/health", headers=_ops(mint_token))
    finally:
        app.dependency_overrides.pop(storage, None)
    body = response.json()
    assert response.status_code == 200
    assert body["checks"]["storage"]["status"] == "down"
    assert body["checks"]["storage"]["detail"] == "检查超时"
    assert body["checks"]["database"]["status"] == "ok"
    assert body["status"] == "degraded"


async def test_missing_worker_heartbeat_is_degraded(
    client: AsyncClient, mint_token: MintTokenFn, fake_redis: FakeRedis
) -> None:
    fake_redis.heartbeats = False
    body = (await client.get("/platform/health", headers=_ops(mint_token))).json()
    assert body["checks"]["queue"]["status"] == "degraded"
    assert body["checks"]["queue"]["metrics"]["extractionWorkerAlive"] is False
    assert body["status"] == "degraded"


async def test_stale_model_test_flags_models(
    client: AsyncClient,
    mint_token: MintTokenFn,
    fake_redis: FakeRedis,
    platform_model: ModelProfile,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    async with session_factory() as session:
        row = await session.get(ModelProfile, platform_model.id)
        assert row is not None
        row.last_tested_at = now() - timedelta(days=8)
        await session.commit()
    body = (await client.get("/platform/health", headers=_ops(mint_token))).json()
    assert body["checks"]["models"]["status"] == "degraded"
    assert body["checks"]["models"]["items"][0]["stale"] is True


async def test_no_secret_leakage(
    client: AsyncClient, mint_token: MintTokenFn, fake_redis: FakeRedis, platform_model: ModelProfile
) -> None:
    fake_redis.ping_error = True
    app.dependency_overrides[storage] = lambda: BrokenStorage()
    try:
        response = await client.get("/platform/health", headers=_ops(mint_token))
    finally:
        app.dependency_overrides.pop(storage, None)
    text = json.dumps(response.json(), ensure_ascii=False)
    for needle in (
        "s3cret",
        "redis-internal",
        "minio.internal",
        "AKIA123",
        "secret-gateway",
        "://",
        "sqlite",
    ):
        assert needle not in text, needle
