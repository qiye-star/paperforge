"""``ProgressBus``/``ProgressEvent`` 的断网单测。docs/rebuild/08 stage 08 T13。

不连真实 Redis——``_FakeRedisClient``/``_FakePubSub`` 是本文件私有的最小内存假实现,只覆盖
``ProgressBus`` 实际调用的四个命令（``incr``/``expire``/``publish``/``get``）与一个
pub/sub 子集（``subscribe``/``listen``/``unsubscribe``/``aclose``）,不是通用 Redis 模拟器。

pub/sub 部分刻意做成"频道的完整发布历史,任何订阅者都能从头完整遍历",而不是照抄真实
Redis"订阅之后才能收到消息,订阅前发生的一律错过"的语义——``ProgressBus.subscribe()``
的 ``after_seq`` 参数本身就是用来在"能拿到完整历史"的前提下做去重/跳过的（Redis pub/sub
没有重放,``after_seq`` 解决的是另一个问题:同一条连接多次重连时避免重复处理已经处理过的
序号）,这里只需要验证这层过滤逻辑本身是否正确,不需要额外模拟真实网络时序的竞态条件。
"""

from __future__ import annotations

from collections import defaultdict
from collections.abc import AsyncIterator, Mapping
from typing import Any
from uuid import uuid4

import pytest

from jianti_adapters.ingestion.repository import ProgressPublisher
from jianti_adapters.queue.events import ProgressEvent, doc_channel, queue_channel, seq_key
from jianti_adapters.queue.progress import ProgressBus, progress_percent
from jianti_core.time import now

# ── 内存假 Redis（测试专用，见模块 docstring） ──────────────────────────────


class _FakeRedisClient:
    def __init__(self, *, fail: bool = False) -> None:
        self._counters: dict[str, int] = {}
        self.channels: dict[str, list[str]] = defaultdict(list)
        self._fail = fail

    def _maybe_fail(self) -> None:
        if self._fail:
            raise ConnectionError("simulated redis outage")

    async def incr(self, name: str) -> int:
        self._maybe_fail()
        self._counters[name] = self._counters.get(name, 0) + 1
        return self._counters[name]

    async def expire(self, name: str, time: int) -> bool:
        self._maybe_fail()
        return True

    async def publish(self, channel: str, message: str) -> int:
        self._maybe_fail()
        self.channels[channel].append(message)
        return 1

    async def get(self, name: str) -> str | None:
        self._maybe_fail()
        value = self._counters.get(name)
        return None if value is None else str(value)

    def pubsub(self) -> _FakePubSub:
        return _FakePubSub(self)

    async def aclose(self) -> None:
        return None


class _FakePubSub:
    def __init__(self, client: _FakeRedisClient) -> None:
        self._client = client
        self._channel: str | None = None

    async def subscribe(self, *channels: str) -> None:
        self._channel = channels[0]

    def listen(self) -> AsyncIterator[Mapping[str, Any]]:
        return self._iter_messages()

    async def _iter_messages(self) -> AsyncIterator[Mapping[str, Any]]:
        assert self._channel is not None
        # list(...)：对当前历史拍一次快照再遍历，语义上对应"新订阅者读到订阅那一刻已有的
        # 全部历史"，不会因为遍历过程中又有新 publish() 追加而导致这里死循环等新消息。
        for payload in list(self._client.channels[self._channel]):
            yield {"type": "message", "channel": self._channel, "data": payload}

    async def unsubscribe(self, *channels: str) -> None:
        self._channel = None

    async def aclose(self) -> None:
        return None


def _events_on(client: _FakeRedisClient, channel: str) -> list[ProgressEvent]:
    return [ProgressEvent.from_json(raw) for raw in client.channels.get(channel, [])]


# ── Protocol 一致性：mypy 静态检查（照抄 tests/unit/test_ingestion_port_conformance.py） ──
# ``ProgressBus.publish`` 必须结构性等价于 ``ProgressPublisher.publish``——这个赋值本身
# 就是断言："能构造一个赋值给 Protocol 类型的变量" 这件事只有签名完全匹配时 mypy 才放行。
_check: ProgressPublisher = ProgressBus(_FakeRedisClient())


def test_progress_bus_satisfies_progress_publisher() -> None:
    assert _check is not None


async def test_publish_through_the_protocol_type_populates_phase_and_message_by_name() -> None:
    """Task 13 review 修复轮 1，finding 2：mypy 的 ``_check: ProgressPublisher =

    ProgressBus(...)`` 只能防"新增/删掉一个必需参数"这类结构性错误——``phase``/
    ``message`` 两个具名参数在 ``ProgressPublisher.publish``/``ProgressBus.publish``
    的签名里都跟着一个 ``**extra: Any`` 收尾，未来如果有人把其中一个改了名字（比如
    ``phase`` 改成 ``stage``），mypy 类型检查**不会报错**——调用方原样传 ``phase=...``
    会被新签名的 ``**extra: Any`` 悄悄吸收，值就再也进不了 ``ProgressEvent.phase``，
    这是一个纯运行时才能抓到的回归,静态检查对它没有防御力。

    这条测试特意经过一个声明成 ``ProgressPublisher`` Protocol 类型的变量去调用
    ``publish()``（不是直接用 ``ProgressBus`` 具体类），确保测的是"调用方只知道
    Protocol 形状,IDE 不会用具体类的参数名提示帮忙对齐"这个真实使用场景——
    ``SqlExtractionRepository._publish()``（``repository.py``）正是通过这个 Protocol
    类型持有 ``self._progress`` 的，不是直接依赖 ``ProgressBus``。
    """
    client = _FakeRedisClient()
    publisher: ProgressPublisher = ProgressBus(client)
    tenant_id, document_id = uuid4(), uuid4()

    await publisher.publish(
        tenant_id=tenant_id, document_id=document_id, phase="receiving", message="第 3 题"
    )

    events = _events_on(client, doc_channel(tenant_id, document_id))
    assert len(events) == 1
    # 这两条是这条测试真正要抓的回归：phase/message 改名之后，这两个值会变成 None
    # （落进了 **extra 而不是命中同名的具名参数），下面的等值断言会失败。
    assert events[0].phase == "receiving"
    assert events[0].message == "第 3 题"
    # 附带断言：只传了 phase/message，没有任何 job/question 触发字段，kind 理应落在
    # "phase" 分支——如果 phase/message 意外滑进了 **extra，这条断言本身还是会通过
    # （extra 里的 "phase"/"message" 两个 key 不在 _JOB_KWARGS/_QUESTION_KWARGS 里），
    # 所以不能替代上面两条值相等的断言，只作为这条测试语义的补充说明。
    assert events[0].kind == "phase"


# ── seq 单调递增 ─────────────────────────────────────────────────────────


async def test_seq_is_monotonic_per_document() -> None:
    client = _FakeRedisClient()
    bus = ProgressBus(client)
    tenant_id = uuid4()
    doc_a, doc_b = uuid4(), uuid4()

    for i in range(5):
        await bus.publish(tenant_id=tenant_id, document_id=doc_a, phase="receiving", message=f"第 {i + 1} 题")

    events_a = _events_on(client, doc_channel(tenant_id, doc_a))
    assert [event.seq for event in events_a] == [1, 2, 3, 4, 5]

    # 另一份文档的计数器互不干扰——从 1 开始，不受 doc_a 已经发到 5 影响。
    await bus.publish(tenant_id=tenant_id, document_id=doc_b, phase="receiving", message="另一份文档")
    events_b = _events_on(client, doc_channel(tenant_id, doc_b))
    assert [event.seq for event in events_b] == [1]
    assert await bus.current_seq(doc_a) == 5


# ── kind 推断 ────────────────────────────────────────────────────────────


async def test_kind_inference_from_kwargs() -> None:
    """number/total/completed_count → question；status/attempt → job；只有 phase/message

    → phase（progress.py::_infer_kind 文档的前三条规则）。
    """
    client = _FakeRedisClient()
    bus = ProgressBus(client)
    tenant_id, document_id = uuid4(), uuid4()

    await bus.publish(tenant_id=tenant_id, document_id=document_id, number="1", total=5, completed_count=1)
    await bus.publish(tenant_id=tenant_id, document_id=document_id, status="retry_wait", attempt=2)
    await bus.publish(tenant_id=tenant_id, document_id=document_id, phase="analyzing", message="正在生成解析")

    events = _events_on(client, doc_channel(tenant_id, document_id))
    assert [event.kind for event in events] == ["question", "job", "phase"]


async def test_terminal_status_without_job_suffix_fields_is_done() -> None:
    """status 落在终态集合且没有再传 attempt/next_attempt_at/last_error → done；

    传了其中之一（这里是 last_error）→ 仍然是 job，不是 done（_infer_kind 第 2 条规则）。
    """
    client = _FakeRedisClient()
    bus = ProgressBus(client)
    tenant_id, document_id = uuid4(), uuid4()

    await bus.publish(tenant_id=tenant_id, document_id=document_id, status="complete")
    await bus.publish(tenant_id=tenant_id, document_id=document_id, status="failed", last_error="超时")
    await bus.publish(tenant_id=tenant_id, document_id=document_id, phase="done")

    events = _events_on(client, doc_channel(tenant_id, document_id))
    assert [event.kind for event in events] == ["done", "job", "done"]


# ── 队列频道只收 job/done ────────────────────────────────────────────────


async def test_only_job_and_done_events_reach_the_queue_channel() -> None:
    client = _FakeRedisClient()
    bus = ProgressBus(client)
    tenant_id, document_id = uuid4(), uuid4()

    await bus.publish(tenant_id=tenant_id, document_id=document_id, phase="receiving", message="进度")
    await bus.publish(tenant_id=tenant_id, document_id=document_id, number="3", total=10, completed_count=3)
    await bus.publish(tenant_id=tenant_id, document_id=document_id, status="processing", attempt=2)
    await bus.publish(tenant_id=tenant_id, document_id=document_id, phase="done")

    doc_events = _events_on(client, doc_channel(tenant_id, document_id))
    assert [event.kind for event in doc_events] == ["phase", "question", "job", "done"]

    queue_events = _events_on(client, queue_channel(tenant_id))
    assert [event.kind for event in queue_events] == ["job", "done"]


# ── publish 永不抛异常 ───────────────────────────────────────────────────


async def test_publish_never_raises_when_redis_is_down(caplog: pytest.LogCaptureFixture) -> None:
    """进度是派生信息，document_jobs 才是真相——识题不能因为进度条推不出去而失败。"""
    caplog.set_level("WARNING", logger="jianti.queue")
    client = _FakeRedisClient(fail=True)
    bus = ProgressBus(client)

    # 不抛——这是这条测试真正要证明的事。
    await bus.publish(tenant_id=uuid4(), document_id=uuid4(), phase="receiving", message="x")

    assert "进度事件发布失败" in caplog.text


# ── 频道名携带租户 ───────────────────────────────────────────────────────


def test_channel_names_carry_the_tenant() -> None:
    tenant_id, document_id = uuid4(), uuid4()

    assert doc_channel(tenant_id, document_id) == f"jianti:progress:doc:{tenant_id}:{document_id}"
    assert queue_channel(tenant_id) == f"jianti:progress:queue:{tenant_id}"
    assert seq_key(document_id) == f"jianti:progress:seq:{document_id}"

    other_tenant = uuid4()
    assert doc_channel(tenant_id, document_id) != doc_channel(other_tenant, document_id)
    assert queue_channel(tenant_id) != queue_channel(other_tenant)


# ── ProgressEvent JSON 往返 ──────────────────────────────────────────────


def test_progress_event_round_trips_uuid_and_datetime() -> None:
    tenant_id, document_id = uuid4(), uuid4()
    event = ProgressEvent(
        seq=7,
        kind="job",
        tenant_id=tenant_id,
        document_id=document_id,
        at=now(),
        status="retry_wait",
        attempt=2,
        next_attempt_at=now(),
        last_error="超时",
    )

    restored = ProgressEvent.from_json(event.to_json())

    assert restored == event
    assert isinstance(restored.tenant_id, type(tenant_id))
    assert isinstance(restored.at, type(event.at))


def test_progress_event_round_trips_bytes_payload() -> None:
    """Redis 连接没开 decode_responses 时 pub/sub 消息体是 bytes——from_json 原生支持。"""
    event = ProgressEvent(seq=1, kind="phase", tenant_id=uuid4(), document_id=uuid4(), at=now())

    restored = ProgressEvent.from_json(event.to_json().encode("utf-8"))

    assert restored == event


# ── after_seq 去重 ───────────────────────────────────────────────────────


async def test_events_at_or_below_last_event_id_are_suppressed() -> None:
    client = _FakeRedisClient()
    bus = ProgressBus(client)
    tenant_id, document_id = uuid4(), uuid4()

    for i in range(5):
        await bus.publish(
            tenant_id=tenant_id, document_id=document_id, phase="receiving", message=f"第 {i + 1} 题"
        )

    received = [event async for event in bus.subscribe(tenant_id, document_id, after_seq=3)]

    assert [event.seq for event in received] == [4, 5]


async def test_subscribe_with_document_id_none_reads_the_queue_channel() -> None:
    client = _FakeRedisClient()
    bus = ProgressBus(client)
    tenant_id, document_id = uuid4(), uuid4()

    await bus.publish(tenant_id=tenant_id, document_id=document_id, status="processing", attempt=1)

    received = [event async for event in bus.subscribe(tenant_id, None, after_seq=0)]

    assert [event.kind for event in received] == ["job"]


# ── 快照必须先于任何增量（顺序协议，见 progress.py 模块 docstring） ───────────


async def test_snapshot_is_emitted_before_any_delta() -> None:
    """``ProgressBus.subscribe()`` 本身不产生 ``kind="snapshot"`` 的事件（见

    ``progress.py`` 模块 docstring「这个类只管实时增量」）——这条测试验证的是 T15
    （未来的 SSE 端点）将要实现的顺序协议本身是自洽的：用 ``current_seq()`` 读到的
    ``seq0`` 拼一条快照事件排在最前面，再用 ``subscribe(after_seq=seq0)`` 转发严格
    更新的增量，不多不少、不早不晚。
    """
    client = _FakeRedisClient()
    bus = ProgressBus(client)
    tenant_id, document_id = uuid4(), uuid4()

    await bus.publish(tenant_id=tenant_id, document_id=document_id, phase="receiving", message="第 1 题")
    seq0 = await bus.current_seq(document_id)
    await bus.publish(tenant_id=tenant_id, document_id=document_id, phase="receiving", message="第 2 题")

    snapshot_event = ProgressEvent(
        seq=seq0,
        kind="snapshot",
        tenant_id=tenant_id,
        document_id=document_id,
        at=now(),
        snapshot={"completedCount": 1},
    )

    async def ordered_stream() -> AsyncIterator[ProgressEvent]:
        yield snapshot_event
        async for event in bus.subscribe(tenant_id, document_id, after_seq=seq0):
            yield event

    received = [event async for event in ordered_stream()]

    assert received[0].kind == "snapshot"
    assert received[0].seq == seq0
    assert [event.seq for event in received[1:]] == [seq0 + 1]


def test_progress_percent_is_shared_by_snapshot_and_question_events() -> None:
    assert progress_percent(0, None) == 0
    assert progress_percent(3, 0) == 0
    assert progress_percent(1, 3) == 33
    assert progress_percent(2, 8) == 25
    assert progress_percent(9, 8) == 100
