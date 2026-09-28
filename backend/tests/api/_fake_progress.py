"""``ProgressBus``/``TaskQueuePort`` 的内存假实现，供 ``test_document_events.py``/

``test_queue_router.py`` 覆盖 ``progress_bus()``/``task_queue()`` 依赖用——不连真实 Redis，
同 ``tests/unit/_fake_extraction.py`` 的命名与用途惯例。docs/rebuild/08 stage 08 T15。
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Sequence
from uuid import UUID

from jianti_adapters.queue.events import ProgressEvent


class FakeProgressBus:
    """满足 ``jianti_api.sse.ProgressBusLike`` 的最小假实现。

    ``events`` 是这次订阅要重放的固定序列（只转发 ``event.seq > after_seq`` 的部分，
    与真实 ``ProgressBus.subscribe()`` 同一条去重规则）。重放完之后的行为由
    ``hang_after_events`` 控制：

    - ``True``（默认，贴近真实 Redis pub/sub 的行为——订阅永远不会自己结束）：**永久
      挂起**（``await asyncio.Event().wait()``，永不 ``set()``）。
    - ``False``：直接返回（干净结束），触发 ``jianti_api.sse.iter_progress_events``
      "订阅源自己结束就结束整条流"的分支（见该模块 docstring）。这是给
      ``tests/api/test_document_events.py``/``test_queue_router.py`` 用的——那批测试
      走真实 HTTP（``httpx.ASGITransport`` 会把整个响应体攒完才返回，没法在一条
      "永远不结束"的流上提前断开读取），需要整条 SSE 响应在有限时间内自然完工。

    ``fail=True`` 时 ``subscribe()``/``current_seq()`` 都直接抛出，模拟 Redis 整体不可达
    （brief「Redis 挂了时 SSE 不能 500」一节要测的场景）。
    """

    def __init__(
        self,
        *,
        events: Sequence[ProgressEvent] = (),
        fail: bool = False,
        seq: int = 0,
        hang_after_events: bool = True,
    ) -> None:
        self.events = list(events)
        self.fail = fail
        self.seq = seq
        self.hang_after_events = hang_after_events
        #: 每次 subscribe() 调用记一条 (tenant_id, document_id, after_seq)——
        #: 测试用它断言 Last-Event-ID 确实被转发进了 after_seq。
        self.subscribe_calls: list[tuple[UUID, UUID | None, int]] = []

    async def subscribe(
        self, tenant_id: UUID, document_id: UUID | None, *, after_seq: int = 0
    ) -> AsyncIterator[ProgressEvent]:
        self.subscribe_calls.append((tenant_id, document_id, after_seq))
        if self.fail:
            raise ConnectionError("simulated redis outage")
        for event in self.events:
            if event.seq > after_seq:
                yield event
        if self.hang_after_events:
            await asyncio.Event().wait()

    async def current_seq(self, document_id: UUID) -> int:
        if self.fail:
            raise ConnectionError("simulated redis outage")
        return self.seq


class FakeTaskQueue:
    """满足 ``jianti_domains.ports.TaskQueuePort`` 的最小假实现，记录每次调用。"""

    def __init__(self, *, queued: bool = True) -> None:
        self.queued = queued
        self.calls: list[tuple[UUID, UUID, float]] = []
        self.grading_calls: list[tuple[UUID, UUID]] = []

    async def enqueue_extraction(
        self, *, tenant_id: UUID, document_id: UUID, delay_seconds: float = 0.0
    ) -> bool:
        self.calls.append((tenant_id, document_id, delay_seconds))
        return self.queued

    async def enqueue_grading(self, *, tenant_id: UUID, run_id: UUID) -> bool:
        self.grading_calls.append((tenant_id, run_id))
        return self.queued
