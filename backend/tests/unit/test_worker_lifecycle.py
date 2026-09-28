"""``jianti_worker.lifecycle.on_shutdown`` 的断网单测。

docs/plan/13 R5：``ActiveLease`` 带 ``release`` 回调。

08 从没有测试直接调过 ``on_shutdown``（计划事实 12）。这里只 monkeypatch 掉 ``lifecycle`` 模块已经 import 的
``session_scope``/``release_lease``/``get_engine`` 三个名字，不连 PostgreSQL：验证两种条目——注入了 ``release``
回调的（批改）与只有 ``document_id`` 的（识题，08 原样）——都被逐个释放，一个失败不连累其余。
"""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import datetime
from typing import Any
from uuid import UUID, uuid4

import pytest

from jianti_worker import lifecycle as lifecycle_module
from jianti_worker.lifecycle import ActiveLease, on_shutdown

_SESSION = object()


@asynccontextmanager
async def _fake_session_scope() -> AsyncIterator[object]:
    yield _SESSION


class _FakeEngine:
    def __init__(self) -> None:
        self.disposed = False

    async def dispose(self) -> None:
        self.disposed = True


@pytest.fixture
def engine(monkeypatch: pytest.MonkeyPatch) -> _FakeEngine:
    fake = _FakeEngine()
    monkeypatch.setattr(lifecycle_module, "session_scope", _fake_session_scope)
    monkeypatch.setattr(lifecycle_module, "get_engine", lambda: fake)
    return fake


async def test_on_shutdown_calls_injected_release_and_legacy_release(
    engine: _FakeEngine, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    legacy_calls: list[tuple[object, UUID, str]] = []

    async def _fake_release_lease(
        session: object, document_id: UUID, worker_id: str, *, now: datetime
    ) -> int:
        legacy_calls.append((session, document_id, worker_id))
        return 1

    monkeypatch.setattr(lifecycle_module, "release_lease", _fake_release_lease)
    injected_calls: list[tuple[object, datetime]] = []

    async def _release(session: Any, at: datetime) -> bool:
        injected_calls.append((session, at))
        return True

    document_id = uuid4()
    run_id = uuid4()
    ctx: dict[str, Any] = {
        "worker_id": "w-1",
        "active": {
            document_id: ActiveLease(document_id=document_id, tenant_id=uuid4()),
            run_id: ActiveLease(tenant_id=uuid4(), release=_release),
        },
    }

    with caplog.at_level(logging.INFO, logger="jianti.worker"):
        await on_shutdown(ctx)

    assert ctx["shutting_down"] is True
    assert legacy_calls == [(_SESSION, document_id, "w-1")]
    assert len(injected_calls) == 1
    assert injected_calls[0][0] is _SESSION
    assert engine.disposed is True
    assert "worker 已释放 2 个租约" in caplog.text


async def test_on_shutdown_keeps_going_when_one_release_fails(
    engine: _FakeEngine, caplog: pytest.LogCaptureFixture
) -> None:
    released: list[str] = []

    async def _boom(session: Any, at: datetime) -> bool:
        raise RuntimeError("数据库抖动")

    async def _ok(session: Any, at: datetime) -> bool:
        released.append("ok")
        return True

    ctx: dict[str, Any] = {
        "worker_id": "w-1",
        "active": {uuid4(): ActiveLease(release=_boom), uuid4(): ActiveLease(release=_ok)},
    }

    with caplog.at_level(logging.INFO, logger="jianti.worker"):
        await on_shutdown(ctx)

    assert released == ["ok"]
    assert "worker 已释放 1 个租约" in caplog.text


def test_active_lease_needs_a_release_path() -> None:
    """既没有 ``release`` 回调也没有 ``document_id`` 的条目 on_shutdown 无从释放——构造时就拒绝。"""
    with pytest.raises(TypeError):
        ActiveLease(tenant_id=uuid4())


async def test_on_shutdown_counts_only_leases_actually_released(
    engine: _FakeEngine, caplog: pytest.LogCaptureFixture
) -> None:
    """审查 Minor 1：回调返回 False（重复释放 / 租约已被回收，0 行）不计入「已释放 N 个」。"""

    async def _released(session: Any, at: datetime) -> bool:
        return True

    async def _already_gone(session: Any, at: datetime) -> bool:
        return False

    ctx: dict[str, Any] = {
        "worker_id": "w-1",
        "active": {uuid4(): ActiveLease(release=_released), uuid4(): ActiveLease(release=_already_gone)},
    }

    with caplog.at_level(logging.INFO, logger="jianti.worker"):
        await on_shutdown(ctx)

    assert "worker 已释放 1 个租约" in caplog.text
