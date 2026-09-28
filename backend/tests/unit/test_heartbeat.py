"""``LeaseHeartbeat`` 的断网单测。fix round 1 finding 2——心跳自身的非预期异常不能

盖过宿主任务体内真正的业务异常。只 monkeypatch 掉 ``jianti_worker.heartbeat`` 已经
import 过的 ``session_scope``/``renew_lease`` 两个名字（同 `tests/integration/
test_extract_document_task.py` 换掉 ``get_model_gateway``/``get_storage`` 的手法），
不连真实 PostgreSQL。
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from uuid import uuid4

import pytest

from jianti_core.config import settings
from jianti_worker import heartbeat as heartbeat_module
from jianti_worker.heartbeat import LeaseHeartbeat


class _RenewDbError(Exception):
    """模拟续租时的非预期数据库抖动——不是 ``renew_lease`` 正常返回 ``False`` 那种

    "租约真的丢了"。
    """


class _BusinessError(Exception):
    """模拟宿主任务体内真正需要传播出去的业务异常（比如 `ExtractionProtocolError`）。"""


@asynccontextmanager
async def _fake_session_scope() -> AsyncIterator[None]:
    yield None


async def _raise_renew_error(*args: object, **kwargs: object) -> bool:
    raise _RenewDbError("模拟续租时的数据库连接抖动")


async def test_heartbeat_renew_error_does_not_shadow_business_exception_from_the_host_block(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """`_beat()` 续租时如果抛出一个非预期异常（不是 `renew_lease` 正常返回 `False`），

    必须被吞掉+记警告，不能从后台心跳 Task 里逃逸、在 `__aexit__` 里把宿主任务体内
    真正的业务异常替换掉。

    复现手法：把 `renew_lease` monkeypatch 成一个每次都抛 `_RenewDbError` 的假函数，
    心跳间隔压到接近 0，让它在 `async with` 块体结束前至少跳动几拍；块体本身在短暂
    等待之后抛出一个完全不同的 `_BusinessError`。修复前，`__aexit__` 里
    `await self._beat_task` 会把 `_beat_task` 早就存下的 `_RenewDbError` 重新抛出，
    取代块体本该传播的 `_BusinessError`（`pytest.raises(_BusinessError)` 会因为实际
    抛出的是 `_RenewDbError` 而不匹配、测试直接报错）；修复后，`_RenewDbError` 在
    `_beat()` 内部就被吞掉，只有 `_BusinessError` 真正传播出 `async with` 语句。
    """
    monkeypatch.setattr(heartbeat_module, "session_scope", _fake_session_scope)
    monkeypatch.setattr(heartbeat_module, "renew_lease", _raise_renew_error)
    # `heartbeat.py` 是 `from jianti_core.config import settings`——同一个全局单例对象，
    # 这里直接从源头 import 再 monkeypatch 就对它生效，不用穿透
    # `heartbeat_module.settings`（那会被 mypy strict 的 `no_implicit_reexport` 判定成
    # 访问一个未显式导出的属性，同 `tests/unit/test_extraction_service.py` 里
    # monkeypatch 全局 `time.monotonic` 的理由一致）。
    monkeypatch.setattr(settings, "extraction_heartbeat_seconds", 0.01)

    host_task = asyncio.current_task()
    assert host_task is not None

    with pytest.raises(_BusinessError):
        async with LeaseHeartbeat(document_id=uuid4(), worker_id="worker-1", host_task=host_task):
            # 留出足够时间让后台 _beat() 至少跳动几拍、真的跑到 renew_lease 抛错那一行
            # （不止一次——证明它是"吞掉之后继续下一拍"，不是侥幸只吞了一次）。
            await asyncio.sleep(0.05)
            raise _BusinessError("宿主任务体内的真实业务异常")


async def test_heartbeat_still_cancels_host_task_when_renew_lease_genuinely_returns_false(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """回归护栏：finding 2 的修复只吞"非预期异常"，`renew_lease` 明确返回 `False`

    （租约真的丢了）这条预期分支必须保持原样——继续取消宿主任务，不能被这次修复
    误伤。
    """
    monkeypatch.setattr(heartbeat_module, "session_scope", _fake_session_scope)

    async def _renew_returns_false(*args: object, **kwargs: object) -> bool:
        return False

    monkeypatch.setattr(heartbeat_module, "renew_lease", _renew_returns_false)
    monkeypatch.setattr(settings, "extraction_heartbeat_seconds", 0.01)

    async def _long_running_host_body() -> None:
        await asyncio.sleep(5)

    host_task = asyncio.ensure_future(_long_running_host_body())

    async with LeaseHeartbeat(document_id=uuid4(), worker_id="worker-1", host_task=host_task):
        with pytest.raises(asyncio.CancelledError):
            await host_task

    assert host_task.cancelled() is True


# ── docs/plan/13 R5：注入 ``renew`` 回调（批改队列用同一个心跳，续的是 ``grading_runs``）──


async def test_heartbeat_with_injected_renew_passes_session_and_now_and_uses_interval(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """注入模式下心跳只管「开短会话 → 调回调」：回调拿到会话与当拍时间，间隔用构造参数，不读识题的设置。"""
    monkeypatch.setattr(heartbeat_module, "session_scope", _fake_session_scope)
    # 识题间隔设得很大：若注入模式误读了它，下面 0.05 秒内一拍都不会跳。
    monkeypatch.setattr(settings, "extraction_heartbeat_seconds", 3600)
    calls: list[tuple[object, object]] = []

    async def _renew(session: object, at: object) -> bool:
        calls.append((session, at))
        return True

    host_task = asyncio.current_task()
    assert host_task is not None
    async with LeaseHeartbeat(renew=_renew, interval_seconds=0.01, host_task=host_task):
        await asyncio.sleep(0.05)

    assert len(calls) >= 2
    assert all(session is None for session, _ in calls)  # _fake_session_scope 产出 None
    stamps = [at for _, at in calls]
    assert stamps == sorted(stamps)


async def test_heartbeat_with_injected_renew_cancels_host_when_lease_lost(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(heartbeat_module, "session_scope", _fake_session_scope)

    async def _renew(session: object, at: object) -> bool:
        return False

    host_task = asyncio.ensure_future(asyncio.sleep(5))
    async with LeaseHeartbeat(renew=_renew, interval_seconds=0.01, host_task=host_task):
        with pytest.raises(asyncio.CancelledError):
            await host_task

    assert host_task.cancelled() is True


async def test_heartbeat_with_injected_renew_swallows_unexpected_errors(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """finding 2 的规则对注入模式同样成立：回调抛非预期异常不能盖过块体的业务异常。"""
    monkeypatch.setattr(heartbeat_module, "session_scope", _fake_session_scope)

    host_task = asyncio.current_task()
    assert host_task is not None
    with pytest.raises(_BusinessError):
        async with LeaseHeartbeat(renew=_raise_renew_error, interval_seconds=0.01, host_task=host_task):
            await asyncio.sleep(0.05)
            raise _BusinessError("宿主任务体内的真实业务异常")


def test_heartbeat_rejects_ambiguous_construction() -> None:
    """两种构造方式二选一。

    注入 ``renew`` 就必须给间隔、且不能再给 ``document_id``；不注入就必须给识题的两个参数。
    """
    loop = asyncio.new_event_loop()
    try:
        host_task = loop.create_task(asyncio.sleep(0))

        async def _renew(session: object, at: object) -> bool:
            return True

        with pytest.raises(TypeError):
            LeaseHeartbeat(renew=_renew, host_task=host_task)
        with pytest.raises(TypeError):
            LeaseHeartbeat(
                renew=_renew, interval_seconds=1, document_id=uuid4(), worker_id="w", host_task=host_task
            )
        with pytest.raises(TypeError):
            LeaseHeartbeat(document_id=uuid4(), host_task=host_task)
        loop.run_until_complete(host_task)
    finally:
        loop.close()
