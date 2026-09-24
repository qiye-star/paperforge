"""共用的 SSE 编排：订阅 → 快照 → 转发增量 → Redis 挂了就降级成轮询。

docs/rebuild/08 stage 08 T15。``streamDocumentEvents``/``streamQueueEvents`` 两个端点
（分别在 ``jianti_api/routers/documents.py``/``jianti_api/routers/queue.py``）共用这里的
:func:`iter_progress_events`——两处需要的编排逻辑完全一致，只是"读一次权威快照"的取数方式
不同（前者读单文档的 ``load_snapshot()``，后者读租户队列总览），所以把"取数"抽成一个
调用方传入的 ``fetch_snapshot`` 回调，编排本身放在这一个共享模块里，不在两个路由文件里
各写一份、后续改一处忘了改另一处。

## 为什么这不是 ``jianti_adapters.queue.progress`` 的一部分

``ProgressBus``（Task 13，已提交）故意只提供 ``subscribe()``/``current_seq()`` 两个薄薄的
Redis 原语，把"先订阅缓冲、再读快照、把快照当第一条事件发出、之后转发实时增量、增量按
``seq`` 去重"这套编排逻辑明确留给"未来的 SSE 端点"（见该模块 docstring「``subscribe()``
为什么不发 snapshot」一节）。这个文件就是那个"应用层"，它只依赖 ``ProgressBus`` 暴露的
公开接口，不触碰其内部实现。

## Redis 挂了为什么不能让整个请求 500

``ProgressBus.subscribe()`` 内部的 Redis 调用在网络抖动/服务未启动时会抛出异常——如果这里
不接住，SSE 连接会在建立后不久直接断开，前端的进度条永久卡死，而这时数据库里的
``document_jobs``/``documents`` 早已如实记录了真实进度。所以策略是：

1. 订阅失败（包括首次尝试）→ 记一条 WARNING，退化成"每 2 秒读一次 DB 快照,只在
   快照真的变了时才发一条新的 ``snapshot`` 事件"的轮询循环。
2. 降级循环每 ``_RESUBSCRIBE_RETRY_SECONDS`` 秒重新尝试一次真实订阅——Redis 恢复后
   自动切回实时转发，不需要客户端重新连接。

## 降级循环为什么**不能**只看 ``seq``（final review Important 1）

降级循环最初写成"只在 ``seq > boundary`` 时才发新快照"。这在 Redis 只是**订阅**这条
路径出问题（``current_seq()`` 仍能读到递增的计数器）时是对的，但在 Redis **整体**不可达
——也就是这条降级路径唯一存在的理由——时永远不可能成立：两个 ``fetch_snapshot`` 实现
（``routers/documents.py::_load_document_snapshot`` 与 ``routers/queue.py``）在
``bus.current_seq()`` 抛异常时都退化成 ``seq = 0``,于是初始快照的 ``boundary`` 是 0，
之后每一次降级轮询算出来的 ``seq`` 还是 0，``0 > 0`` 恒为假。终审复核用探针脚本实测：
96 次真的改了数据库的轮询，整条流只发出过 1 条事件（初始快照）。

所以变更检测必须**同时**看两个条件——``seq`` 前进，**或者** payload 本身变了
（``ProgressSnapshot`` 的 ``updated_at``/``phase``/``message``/``job_status``/
``completed_count``…… 任何一个字段），这正是 08 阶段文档对这条降级路径的原话
「仅在 ``seq``/``updated_at`` 变化时发 snapshot」：是两个条件，不是一个。SSE 的 ``id:``
字段仍然取 ``max(seq, boundary)``——Redis 中途恢复时客户端带回来的 ``Last-Event-ID``
语义因此不会被降级期间发出的快照弄乱（不会倒退，也不会凭空前进）。
3. 心跳（``ping``）完全不在这个模块的职责范围内——``EventSourceResponse(ping=15)``
   自己起一个独立的 anyio 任务按固定间隔发 ping,与这个生成器产出什么事件无关（见
   ``sse_starlette.sse.EventSourceResponse.__call__`` 的 task group 实现，``_ping``
   与内容生成器是两个并发任务）。这个函数因此可以安心地无超时阻塞在
   "等下一个事件"上,不需要自己再实现一层心跳。

## 订阅时序的已知局限（不是这个模块能修的）

Repository 模块 docstring 明确写着"一次性历史重放做不到,退而求其次做去重"——
``bus.subscribe(...)`` 是一个不透明的异步生成器,内部真正发出 Redis ``SUBSCRIBE`` 命令的
那一步没有对外暴露"已完成"的钩子,所以"先订阅、再读快照"两步之间存在一个真实但极窄的
竞态窗口（理论上，一个事件恰好发生在"我们的 SUBSCRIBE 命令还在网络路上"与
"我们读到的 seq0 快照"之间,会被两边都漏掉）。这里用"先创建订阅任务、通过
``asyncio.sleep(0)`` 让出一次事件循环"作为尽力而为的缓解，不是数学上无懈可击的同步
原语——真正无懈可击的修法需要 ``ProgressBus`` 自己暴露一个"SUBSCRIBE 已经真正生效"的
信号，这超出了 T15（HTTP 层）的改动范围（``jianti_adapters/queue/progress.py`` 是
Task 13 已提交、本任务不应改动的文件）。已记入任务报告 concerns 一节。
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import asdict
from time import monotonic
from typing import Any, Protocol
from uuid import UUID

from sse_starlette import ServerSentEvent

from jianti_adapters.queue.events import ProgressEvent

logger = logging.getLogger("jianti.api.sse")


class ProgressBusLike(Protocol):
    """``jianti_adapters.queue.progress.ProgressBus`` 实际用到的最小子集——独立成
    Protocol 是为了让测试能注入一个不连真实 Redis 的假实现（``FakeProgressBus``），同时
    仍然让真实 ``ProgressBus`` 对着这个类型检查通过（结构类型：真实类的方法签名比这里
    声明的更宽松，宽松的实现满足更严格的 Protocol 是被允许的子类型关系）。与
    ``jianti_adapters.queue.progress._RedisLike``/``_PubSubLike`` 同一个理由。
    """

    def subscribe(
        self, tenant_id: UUID, document_id: UUID | None, *, after_seq: int = 0
    ) -> AsyncIterator[ProgressEvent]:
        """``def`` 不是 ``async def``——见 ``jianti_domains.ports.ModelPort.stream`` 同一条
        理由：这样实现方可以直接写一个 ``async def ... yield ...`` 的异步生成器满足它，
        调用方也能直接 ``async for``，不需要先 ``await`` 拿到迭代器再进入第二段。
        """
        ...

    async def current_seq(self, document_id: UUID) -> int: ...

#: Redis 挂了之后的降级轮询间隔（秒）——brief 明确要求 2 秒。
DEGRADED_POLL_SECONDS = 2.0
#: 降级期间每隔这么久重新尝试一次真实订阅（秒）——brief 明确要求 10 秒。
RESUBSCRIBE_RETRY_SECONDS = 10.0

#: ``fetch_snapshot()`` 的返回形状：(当前 seq, 要序列化进 SSE data 字段的 payload)。
SnapshotFetcher = Callable[[], Awaitable[tuple[int, dict[str, Any]]]]


def _encode(payload: Any) -> str:
    return json.dumps(payload, ensure_ascii=False, default=str)


def parse_last_event_id(raw: str | None) -> int:
    """``Last-Event-ID`` 请求头解析成整数，缺失/无法解析一律按 0（brief 明确要求）。"""
    if raw is None:
        return 0
    try:
        return int(raw)
    except ValueError:
        return 0


async def iter_progress_events(
    bus: ProgressBusLike,
    tenant_id: UUID,
    document_id: UUID | None,
    *,
    after_seq: int,
    fetch_snapshot: SnapshotFetcher,
) -> AsyncIterator[ServerSentEvent]:
    """把"订阅 → 快照 → 转发 → 降级"整套编排产出成一串 ``ServerSentEvent``。

    调用方（路由处理器）必须已经完成租户归属校验——这个函数本身不做鉴权，只管订阅/
    转发/降级，且**不持有**调用方的请求级 ``AsyncSession``（``fetch_snapshot`` 自己按需
    开短事务，见两个路由文件里的实现）。

    ``document_id=None`` 时订阅租户队列总览频道（``streamQueueEvents``），否则订阅单文档
    频道（``streamDocumentEvents``）——原样转发给 ``ProgressBus.subscribe()``。
    """
    seq0, snapshot_payload = await fetch_snapshot()
    yield ServerSentEvent(event="snapshot", id=str(seq0), data=_encode(snapshot_payload))
    boundary = max(seq0, after_seq)
    #: 最近一次**发出去**的 snapshot 事件的 payload——降级轮询的变更检测基准之一，
    #: 见模块 docstring「降级循环为什么不能只看 seq」。实时转发期间不更新它：那段时间
    #: 发出去的是增量事件（形状与快照不同），一旦掉进降级分支，第一次轮询相对这个
    #: "最后一次已知快照"必然是有差异的，正好补一条重新对齐的快照给客户端。
    last_snapshot_payload = snapshot_payload

    while True:
        queue: asyncio.Queue[ProgressEvent] = asyncio.Queue()

        async def _consume(q: asyncio.Queue[ProgressEvent] = queue, start_after: int = boundary) -> None:
            async for event in bus.subscribe(tenant_id, document_id, after_seq=start_after):
                await q.put(event)

        consumer = asyncio.create_task(_consume())
        # 让后台订阅任务先跑起来——见模块 docstring「订阅时序的已知局限」一节，
        # 这不是一个严格的同步原语，只是尽力而为。
        await asyncio.sleep(0)

        try:
            while True:
                get_task = asyncio.ensure_future(queue.get())
                done, _pending = await asyncio.wait(
                    {get_task, consumer}, return_when=asyncio.FIRST_COMPLETED
                )
                if get_task not in done:
                    get_task.cancel()
                    with contextlib.suppress(asyncio.CancelledError):
                        await get_task
                    exc = consumer.exception()
                    if exc is not None:
                        # consumer 抛了异常——真实实现里几乎总是 Redis 断线/连不上,
                        # 降级为轮询。
                        raise exc
                    # consumer **干净**结束（没有异常）：真实 ``ProgressBus.subscribe()``
                    # 是无限循环，正常运作下不会主动返回；这里出现说明订阅源自己认定
                    # "没有更多事件了"——按干净结束流的整条 SSE 连接处理（不是失败,不
                    # 进入下面的降级分支），调用方（客户端）会看到一次正常完成的响应。
                    return
                event = get_task.result()
                if event.seq <= boundary:
                    continue
                boundary = event.seq
                yield ServerSentEvent(event=event.kind, id=str(event.seq), data=_encode(asdict(event)))
        except Exception:
            logger.warning(
                "进度订阅失败/中断，降级为 %.0f 秒轮询（tenant_id=%s document_id=%s）",
                DEGRADED_POLL_SECONDS,
                tenant_id,
                document_id,
                exc_info=True,
            )
        finally:
            consumer.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await consumer

        # 走到这里说明上面的 try 块是从 except 分支落下来的（订阅失败/中断）——干净
        # 结束的分支已经在 try 块内部直接 return 了，不会执行到这一行。
        # 降级：DEGRADED_POLL_SECONDS 一次 DB 轮询，只在快照真的变了（seq 前进**或者**
        # payload 本身变了，见模块 docstring）时才发新快照；RESUBSCRIBE_RETRY_SECONDS
        # 之后回到外层 while True 顶部，重新尝试订阅。
        degraded_since = monotonic()
        while monotonic() - degraded_since < RESUBSCRIBE_RETRY_SECONDS:
            await asyncio.sleep(DEGRADED_POLL_SECONDS)
            seq, payload = await fetch_snapshot()
            if seq <= boundary and payload == last_snapshot_payload:
                continue
            # id 取 max(seq, boundary) 而不是裸 seq：Redis 挂着的时候 seq 恒为 0，
            # 直接用它会让 SSE 的 id 从已经发出去过的值倒退回 0，客户端断线重连时带回
            # 来的 Last-Event-ID 就会把之前已经消费过的实时事件再重放一遍。
            boundary = max(boundary, seq)
            last_snapshot_payload = payload
            yield ServerSentEvent(event="snapshot", id=str(boundary), data=_encode(payload))


__all__ = [
    "DEGRADED_POLL_SECONDS",
    "RESUBSCRIBE_RETRY_SECONDS",
    "ProgressBusLike",
    "iter_progress_events",
    "parse_last_event_id",
]
