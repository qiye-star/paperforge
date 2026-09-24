"""``jianti_api.sse.iter_progress_events`` 的直接单测——不经过 HTTP/ASGI。

``tests/api/test_document_events.py``/``test_queue_router.py`` 走真实 HTTP，但
``httpx.ASGITransport`` 会把整个响应体攒完才返回（见那个模块的 docstring），没法在一条
"降级轮询几秒钟、再自动切回订阅"的真实时序上提前断开读取。直接调用生成器函数本身、
用 ``asyncio.timeout`` + 手动 ``aclose()`` 控制消费到第几条为止，能验证这条更细的时序，
且用 ``monkeypatch`` 把轮询/重订阅间隔调快，测试本身跑得快。docs/rebuild/08 stage 08 T15。
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncGenerator, AsyncIterator
from typing import Any, cast
from uuid import uuid4

import pytest
from sse_starlette import ServerSentEvent

import jianti_api.sse as sse_module
from jianti_adapters.queue.events import ProgressEvent
from jianti_api.sse import iter_progress_events, parse_last_event_id
from jianti_core.time import now
from tests.api._fake_progress import FakeProgressBus


async def _collect(
    gen: AsyncIterator[ServerSentEvent], count: int, *, timeout_seconds: float = 5.0
) -> list[ServerSentEvent]:
    """消费到第 ``count`` 条就 ``aclose()`` 收尾——被测生成器本身在生产环境永远不会
    自己结束（Redis 正常时是无限转发,降级轮询也是"每隔几秒再试一次"的无限循环）,
    这里模拟"客户端断开连接"来终止它，与真实 SSE 连接的生命周期管理方式一致。
    """
    items: list[ServerSentEvent] = []
    try:
        async with asyncio.timeout(timeout_seconds):
            async for item in gen:
                items.append(item)
                if len(items) >= count:
                    break
    finally:
        # ``iter_progress_events`` 的声明返回类型是 ``AsyncIterator``（见该函数 docstring
        # 「为什么是 def 不是 async def」同一条理由），但运行时永远是一个真正的异步生成器，
        # 有 ``aclose()``——同 ``jianti_adapters.queue.lease._rowcount`` 的 cast 手法。
        await cast("AsyncGenerator[ServerSentEvent, None]", gen).aclose()
    return items


def test_parse_last_event_id_defaults_to_zero_on_missing_or_invalid() -> None:
    assert parse_last_event_id(None) == 0
    assert parse_last_event_id("not-a-number") == 0
    assert parse_last_event_id("42") == 42


async def test_iter_progress_events_emits_snapshot_first_then_forwards_realtime() -> None:
    tenant_id = uuid4()
    document_id = uuid4()
    moment = now()
    events = [
        ProgressEvent(seq=1, kind="phase", tenant_id=tenant_id, document_id=document_id, at=moment, phase="x")
    ]
    bus = FakeProgressBus(events=events)  # hang_after_events=True 默认值，贴近真实行为

    async def fetch_snapshot() -> tuple[int, dict[str, Any]]:
        return 0, {"documentId": str(document_id)}

    gen = iter_progress_events(bus, tenant_id, document_id, after_seq=0, fetch_snapshot=fetch_snapshot)
    items = await _collect(gen, 2)

    assert items[0].event == "snapshot"
    assert json.loads(str(items[0].data))["documentId"] == str(document_id)
    assert items[1].event == "phase"
    assert items[1].id == "1"


async def test_iter_progress_events_filters_events_at_or_below_after_seq() -> None:
    tenant_id = uuid4()
    document_id = uuid4()
    moment = now()
    events = [
        ProgressEvent(seq=1, kind="phase", tenant_id=tenant_id, document_id=document_id, at=moment),
        ProgressEvent(seq=2, kind="phase", tenant_id=tenant_id, document_id=document_id, at=moment),
        ProgressEvent(seq=3, kind="phase", tenant_id=tenant_id, document_id=document_id, at=moment),
    ]
    bus = FakeProgressBus(events=events)

    async def fetch_snapshot() -> tuple[int, dict[str, Any]]:
        return 0, {}

    gen = iter_progress_events(bus, tenant_id, document_id, after_seq=2, fetch_snapshot=fetch_snapshot)
    items = await _collect(gen, 2)

    assert items[0].event == "snapshot"
    assert items[1].id == "3"
    assert bus.subscribe_calls == [(tenant_id, document_id, 2)]


async def test_iter_progress_events_degrades_on_subscribe_failure_and_polls_db(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Redis 从一开始就**整体**不可达：不应该抛异常/让调用方看到 500——而是退化成按

    ``DEGRADED_POLL_SECONDS`` 轮询 ``fetch_snapshot()``，并在快照真的变了时发新
    ``snapshot``。用 monkeypatch 把两个间隔常量调到毫秒级，测试本身跑得快。

    ``seq`` 全程钉死在 0，只有 payload 在变——这正是生产里"Redis 整体不可达"的真实
    形状：两个 ``fetch_snapshot`` 实现在 ``bus.current_seq()`` 抛异常时都退化成
    ``seq = 0``（见 ``routers/documents.py::_load_document_snapshot``），所以降级期间
    seq 不可能前进。这个 fixture 之前写成 ``0 → 0 → 1``（人为让 seq 前进），恰好把
    真实接线里唯一坏掉的那一环给绕开了，终审复核的 Important 1 就是这么漏出去的：
    真实场景下 96 次改了数据库的轮询只发出过 1 条事件。
    """
    monkeypatch.setattr(sse_module, "DEGRADED_POLL_SECONDS", 0.01)
    monkeypatch.setattr(sse_module, "RESUBSCRIBE_RETRY_SECONDS", 0.2)

    tenant_id = uuid4()
    document_id = uuid4()
    bus = FakeProgressBus(fail=True)

    # 前两次（初始快照 + 降级轮询第一轮）payload 完全一样，不该多发一条 snapshot；
    # 从第三次起 phase 变了，应该恰好触发一条新的 snapshot 事件。seq 恒为 0。
    phases = iter(["queued", "queued", "receiving"])

    async def fetch_snapshot() -> tuple[int, dict[str, Any]]:
        return 0, {"seq": 0, "phase": next(phases, "receiving")}

    gen = iter_progress_events(bus, tenant_id, document_id, after_seq=0, fetch_snapshot=fetch_snapshot)
    items = await _collect(gen, 2, timeout_seconds=3.0)

    assert items[0].event == "snapshot"
    assert json.loads(str(items[0].data))["phase"] == "queued"
    assert items[1].event == "snapshot"
    assert json.loads(str(items[1].data))["phase"] == "receiving"
    # id 不能倒退成 "0"——降级期间 seq 恒为 0，但 SSE 的 id 取 max(seq, boundary)。
    assert items[1].id == "0"
    # 降级期间应该反复尝试过重新订阅（每 RESUBSCRIBE_RETRY_SECONDS 一次），但 Redis
    # 一直不可达，所以从未真正转发过实时事件——只有 snapshot 事件到达客户端。
    assert len(bus.subscribe_calls) >= 1


async def test_degraded_polling_does_not_re_emit_an_unchanged_snapshot(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """变更检测的另一半：payload 一直不变、seq 也一直不前进时，降级循环必须保持沉默。

    没有这条断言，"改成 payload 比较"很容易退化成"每 2 秒无脑重发一遍快照"——对一个
    挂了十分钟的 Redis 来说那是 300 条完全一样的事件，前端的重渲染开销与日志噪音都是
    白白付出的。
    """
    monkeypatch.setattr(sse_module, "DEGRADED_POLL_SECONDS", 0.01)
    monkeypatch.setattr(sse_module, "RESUBSCRIBE_RETRY_SECONDS", 0.05)

    tenant_id = uuid4()
    document_id = uuid4()
    bus = FakeProgressBus(fail=True)
    calls = 0

    async def fetch_snapshot() -> tuple[int, dict[str, Any]]:
        nonlocal calls
        calls += 1
        return 0, {"seq": 0, "phase": "queued"}

    gen = iter_progress_events(bus, tenant_id, document_id, after_seq=0, fetch_snapshot=fetch_snapshot)
    items: list[ServerSentEvent] = []
    try:
        async with asyncio.timeout(1.0):
            async for item in gen:
                items.append(item)
                if len(items) >= 2:  # pragma: no cover - 第 2 条事件就是 bug 本身
                    break
    except TimeoutError:
        pass
    finally:
        await cast("AsyncGenerator[ServerSentEvent, None]", gen).aclose()

    assert [item.event for item in items] == ["snapshot"]
    # 确实轮询过很多次（不是因为生成器早早卡死才"没多发事件"）。
    assert calls > 3


async def test_iter_progress_events_recovers_after_redis_comes_back(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """降级一段时间后 Redis 恢复：下一次重订阅尝试应该成功，实时事件重新开始转发，
    不需要客户端重新建立 SSE 连接。
    """
    monkeypatch.setattr(sse_module, "DEGRADED_POLL_SECONDS", 0.01)
    monkeypatch.setattr(sse_module, "RESUBSCRIBE_RETRY_SECONDS", 0.05)

    tenant_id = uuid4()
    document_id = uuid4()
    moment = now()
    recovery_event = ProgressEvent(
        seq=1, kind="phase", tenant_id=tenant_id, document_id=document_id, at=moment, phase="recovered"
    )

    class _RecoveringBus(FakeProgressBus):
        """前两次 subscribe() 抛异常，第三次开始正常工作——模拟"Redis 抖了两次，
        第三次重连成功"。"""

        def __init__(self) -> None:
            super().__init__(events=[recovery_event])
            self._subscribe_attempts = 0

        async def subscribe(self, tenant_id, document_id, *, after_seq=0):
            self._subscribe_attempts += 1
            if self._subscribe_attempts <= 2:
                self.subscribe_calls.append((tenant_id, document_id, after_seq))
                raise ConnectionError("simulated redis outage")
            async for event in super().subscribe(tenant_id, document_id, after_seq=after_seq):
                yield event

    bus = _RecoveringBus()

    async def fetch_snapshot() -> tuple[int, dict[str, Any]]:
        return 0, {}

    gen = iter_progress_events(bus, tenant_id, document_id, after_seq=0, fetch_snapshot=fetch_snapshot)
    items = await _collect(gen, 2, timeout_seconds=3.0)

    assert items[0].event == "snapshot"
    assert items[1].event == "phase"
    assert items[1].id == "1"
    assert bus._subscribe_attempts >= 3
