"""Redis 进度总线：``ProgressBus`` 实现 ``jianti_adapters.ingestion.repository.ProgressPublisher``

（见该文件 docstring「进度发布（SSE/Redis）在 Task 13 才有真正的基础设施」一节）,
``load_snapshot()`` 补上它的另一半——从数据库读一次权威快照。docs/rebuild/08 stage 08 T13。

## 为什么 ``publish`` 永不抛异常

``SqlExtractionRepository`` 在每个写方法**事务提交成功之后**同步调用一次
``self._progress.publish(...)``（``repository.py`` 的 ``_publish`` 私有方法）。进度条是
从 ``document_jobs``/``documents`` 派生出来的展示信息,不是真相本身——真相已经在上一步
提交进数据库了。如果这里因为 Redis 抖动/挂掉而抛异常,会让一次已经成功落库的识题结果
在调用方看起来像是失败了,这比"进度条卡住一下"严重得多。所以整个方法体包在一个
``try/except Exception`` 里,照抄 ``jianti_adapters.models.metering.record_usage_safe``
"全系统吞掉这一类异常的地方只有这一处"的写法与注释风格——区别是那边用
``logger.exception``（ERROR 级别,用量写入失败足够严重）,这里按 brief 要求用
``logger.warning``（Redis 抖动是运维噪音,不该在日志里跟"数据写入失败"一个级别）。

**追踪一遍这条规则有没有被结构性破坏的办法**：把方法体从上到下过一遍,确认第一个
``await`` 之前没有任何可能抛异常的语句（``_infer_kind`` 是纯函数,不 IO,不抛）,且
``try`` 块一路包到最后一次 ``publish()`` 调用——这份实现把 ``try:`` 放在方法的第一行,
没有任何 IO 语句在 try 块之外。

## ``subscribe()`` 为什么不发 snapshot

Redis pub/sub 没有历史——订阅者只能收到订阅**之后**发布的消息,连不上"断线前最后
看到的状态"。所以重连协议是三段式（brief「顺序就是全部诀窍」一节的原文）：

1. 调用方（未来的 SSE 端点,T15）先开始消费 ``bus.subscribe(...)``（内部已经
   ``await pubsub.subscribe(channel)`` 订阅上了）,把陆续收到的事件缓冲在一个本地列表里,
   还不急着转发给客户端。
2. 再读 ``seq0 = await bus.current_seq(document_id)`` 与 ``load_snapshot(session, ...)``,
   合成一条 ``kind="snapshot"`` 的 ``ProgressEvent``（``seq=seq0``）作为**第一条**发给
   客户端——快照必须在实时增量之后才去读,否则"先订阅、再读快照"之间的窗口期里发生的
   事件会掉进缝隙,永远不出现在客户端看到的序列里。
3. 转发缓冲期间攒下的消息与之后的实时消息,丢弃 ``seq <= max(seq0, 客户端带来的
   Last-Event-ID)`` 的——这正是本类 ``subscribe()`` 的 ``after_seq`` 参数在做的事:
   一次性历史重放做不到,退而求其次做**去重**。

这个类只负责第 3 步的"丢弃 ``seq <= after_seq`` 的增量"这一半机制,以及暴露
``current_seq()`` 给第 2 步用——真正的"先订阅缓冲、再读快照、再回放缓冲"编排逻辑
属于应用层（T15 的 SSE 端点),不属于这层薄薄的 Redis 封装。
"""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator, Mapping
from typing import Any, Protocol
from uuid import UUID

import redis.asyncio as redis
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models import Document, DocumentJob, TenantSettings
from jianti_adapters.queue.events import (
    ProgressEvent,
    ProgressEventKind,
    ProgressSnapshot,
    doc_channel,
    queue_channel,
    seq_key,
)
from jianti_core.config import settings
from jianti_core.time import now

logger = logging.getLogger("jianti.queue")

#: seq 计数器的 TTL。与 ``jianti_domains.storage_keys.UPLOAD_GRACE_HOURS`` 同一量级
#: （24 小时）的"宽限期"惯例——不需要跟它数值上逐字对齐,只是同一种"防止孤儿 key
#: 在 Redis 里无限堆积"的防御,选一个远超真实识别耗时（通常几分钟）的值即可。
_SEQ_TTL_SECONDS = 24 * 60 * 60

#: kind 推断用的关键字集合，见 ``ProgressBus.publish`` docstring「kind 推断规则」一节。
_QUESTION_KWARGS = frozenset({"number", "total", "completed_count"})
_JOB_KWARGS = frozenset({"status", "attempt", "next_attempt_at", "last_error"})
_JOB_SUFFIX_KWARGS = frozenset({"attempt", "next_attempt_at", "last_error"})
_TERMINAL_JOB_STATUSES = frozenset({"complete", "failed"})


class _PubSubLike(Protocol):
    """``redis.asyncio.client.PubSub`` 用到的最小子集——独立成 Protocol 是为了让

    ``tests/unit/test_progress_events.py`` 能注入一个不连真实 Redis 的内存假客户端,
    同时仍然让 ``ProgressBus`` 对着真实的 ``redis.asyncio.Redis`` 类型检查通过
    （结构类型:真实类的方法签名比这里声明的更宽松,宽松的实现满足更严格的 Protocol
    是被允许的子类型关系）。
    """

    async def subscribe(self, *channels: str) -> None: ...
    def listen(self) -> AsyncIterator[Mapping[str, Any]]: ...
    async def unsubscribe(self, *channels: str) -> None: ...
    async def aclose(self) -> None: ...


class _RedisLike(Protocol):
    """``ProgressBus`` 实际用到的 Redis 命令子集，同上一条注释的理由做成 Protocol。"""

    async def incr(self, name: str) -> int: ...
    async def expire(self, name: str, time: int) -> bool: ...
    async def publish(self, channel: str, message: str) -> int: ...
    async def get(self, name: str) -> str | None: ...
    def pubsub(self) -> _PubSubLike: ...
    async def aclose(self) -> None: ...


def _infer_kind(phase: str | None, extra: Mapping[str, Any]) -> ProgressEventKind:
    """从 ``publish()`` 实际传入的关键字参数推断事件种类——调用方不显式指定 kind。

    规则（按顺序判定，命中即返回，确定性、可测）：

    1. ``phase == "done"``：显式的"整个任务彻底结束"信号，直接判 ``"done"``。
    2. 传了 ``status``/``attempt``/``next_attempt_at``/``last_error`` 之一：这是一次
       任务生命周期状态迁移（queued→processing→retry_wait→complete/failed 或 paused）。
       其中如果 ``status`` 落在终态集合（``complete``/``failed``）**且**没有再传
       ``attempt``/``next_attempt_at``/``last_error`` 这几个"还在继续折腾"才会有的字段,
       判定为 ``"done"``（任务真正完工,不只是状态字段更新）；否则判 ``"job"``。
    3. 传了 ``number``/``total``/``completed_count`` 之一：单题识别进度，判
       ``"question"``。
    4. 否则（只有 ``phase``/``message``，或者两者都没有）：判 ``"phase"``——纯文案性质
       的阶段提示，比如 ``write_progress(phase="analyzing", message="正在生成解析")``。

    ``repository.py`` 当前四处 ``_publish()`` 调用点的实际落点（T13 修复轮 1 之后已经
    改变，这段 docstring 曾经写的是修复之前的旧状态，终审复核 new minor B 纠正）：

    - ``write_progress(phase=..., message=...)`` → ``"phase"``（纯文案阶段提示）。
    - ``persist_question(phase="receiving", message="已识别 N 题", number=…,
      completed_count=…, total=…, percent=…)`` → ``"question"``。10 阶段验收前这里只发一句
      文案、判成 ``"phase"``，指望客户端"从下一次快照里读"题号——但 SSE 只在建连时发一次
      快照，流里根本拿不到逐题题号与百分比。``total``/``percent`` 只在 ``question_total``
      已知时出现（与 ``progress_percent`` 同一公式）。
    - ``write_stream_meta(phase="receiving", message=..., question_total=N)`` →
      也是 ``"phase"``。``question_total`` 刻意不在 ``_QUESTION_KWARGS`` 里——它是
      "这份文档总共几题"这个一次性元信息，不是"当前完成到第几题"的增量。
    - ``finalize(...)`` → ``"job"`` 或 ``"done"``。**这一处是 T13 修复轮 1 finding 1
      改掉的**：它现在会把 ``TerminalDecision`` 的 ``status``（必传）以及
      ``next_attempt_at``/``last_error``（只在非 None 时才作为 kwarg 出现）一起转发
      过来,于是干净的终态（``complete``/``failed``,没有重试时间也没有错误文案）落在
      ``"done"``,而进 ``retry_wait``/带着错误文案的终态落在 ``"job"``。修复之前这里
      只传 ``phase``/``message``,导致租户维度的队列总览频道对每一次终态转换都保持沉默
      ——即使 ``document_jobs`` 已经真的写到了新状态。

    ``"job"``/``"done"`` 因此**不再**是"只有 worker 编排层才可能产生"的分类。仍然成立
    的分工是：``repository.py`` 只发"这一次识题请求内部发生了什么"（含它自己那一次终态
    写入),队列里的生命周期事件（claim、租约丢失、暂停/恢复）由 worker 与
    ``queue/circuit.py`` 那一侧直接调 ``bus.publish(...)``,两条信息流有意分开。
    """
    if phase == "done":
        return "done"

    if any(key in extra for key in _JOB_KWARGS):
        status = extra.get("status")
        has_job_suffix = any(key in extra for key in _JOB_SUFFIX_KWARGS)
        if status in _TERMINAL_JOB_STATUSES and not has_job_suffix:
            return "done"
        return "job"

    if any(key in extra for key in _QUESTION_KWARGS):
        return "question"

    return "phase"


class ProgressBus:
    """Redis pub/sub 进度总线。构造函数接受任何满足 ``_RedisLike`` 的客户端——生产用

    ``create()`` 建一个真实的 ``redis.asyncio.Redis``；测试直接把内存假客户端传进来,
    不需要真实 Redis 进程（见 ``tests/unit/test_progress_events.py``）。
    """

    def __init__(self, client: _RedisLike) -> None:
        self._client = client

    @classmethod
    async def create(cls) -> ProgressBus:
        """用 ``jianti_core.config.settings.redis_url`` 建立连接。

        ``Redis.from_url()`` 只是根据 URL 配好连接池，不会立刻真正建立 TCP 连接
        （懒连接，第一条命令才会真正握手）——所以这一步本身不会因为 Redis 暂时不可达
        而抛异常，失败会推迟到第一次真正发命令的时候，被 ``publish()`` 的
        ``try/except`` 接住。``decode_responses=True``：让 ``get``/pub-sub 消息体统一
        是 ``str`` 而不是 ``bytes``，``ProgressEvent.from_json``/``current_seq`` 不需要
        分别处理两种类型。
        """
        client = redis.Redis.from_url(settings.redis_url, decode_responses=True)
        return cls(client)

    async def publish(
        self,
        *,
        tenant_id: UUID,
        document_id: UUID,
        phase: str | None = None,
        message: str | None = None,
        **extra: Any,
    ) -> None:
        """见模块 docstring「为什么 publish 永不抛异常」一节——匹配

        ``jianti_adapters.ingestion.repository.ProgressPublisher``，签名必须逐字段
        一致（连 ``**extra: Any`` 这个形状本身都不能变成 ``extra: dict`` 之类的近似写法,
        否则 ``SqlExtractionRepository(progress=bus)`` 会在 T14 变成类型错误）。

        整个方法体在 ``try`` 内：INCR 序号 → EXPIRE 续期宽限期 → 组装 ``ProgressEvent``
        → 发到 doc 频道 → ``kind`` 是 ``job``/``done`` 时额外发到 queue 频道。任何一步
        失败（网络、超时、Redis 未启动……）都只记一条 WARNING 然后正常返回，绝不向上
        传播——调用方（``SqlExtractionRepository``）的事务已经提交，这里不能让它看起来
        像失败了。
        """
        try:
            kind = _infer_kind(phase, extra)
            key = seq_key(document_id)
            seq = await self._client.incr(key)
            await self._client.expire(key, _SEQ_TTL_SECONDS)

            event = ProgressEvent(
                seq=int(seq),
                kind=kind,
                tenant_id=tenant_id,
                document_id=document_id,
                at=now(),
                phase=phase,
                message=message,
                number=extra.get("number"),
                total=extra.get("total"),
                completed_count=extra.get("completed_count"),
                percent=extra.get("percent"),
                status=extra.get("status"),
                attempt=extra.get("attempt"),
                next_attempt_at=extra.get("next_attempt_at"),
                last_error=extra.get("last_error"),
            )
            payload = event.to_json()

            await self._client.publish(doc_channel(tenant_id, document_id), payload)
            if kind in ("job", "done"):
                await self._client.publish(queue_channel(tenant_id), payload)
        except Exception:
            # 全系统里 ProgressBus 吞掉异常的唯一位置（同
            # jianti_adapters.models.metering.record_usage_safe 的"只此一处"纪律）。
            # 进度是派生信息，document_jobs 才是真相；识题不能因为进度条推不出去而失败。
            logger.warning("进度事件发布失败，已忽略（document_jobs 才是真相）", exc_info=True)

    async def subscribe(
        self,
        tenant_id: UUID,
        document_id: UUID | None,
        *,
        after_seq: int = 0,
    ) -> AsyncIterator[ProgressEvent]:
        """``document_id=None`` 订阅队列总览频道；否则订阅单文档频道。

        丢弃 ``seq <= after_seq`` 的事件——去重用，不是重放（Redis pub/sub 没有历史）。
        这个方法本身不发 snapshot 事件，调用方（未来的 SSE 端点）负责在订阅建立后自己读
        一次 DB 快照并作为第一条事件发出——这个类只管实时增量（见模块 docstring）。
        """
        channel = queue_channel(tenant_id) if document_id is None else doc_channel(tenant_id, document_id)
        pubsub = self._client.pubsub()
        await pubsub.subscribe(channel)
        try:
            async for raw in pubsub.listen():
                if raw.get("type") != "message":
                    # subscribe() 确认消息（type="subscribe"）等非负载消息——不是增量事件。
                    continue
                event = ProgressEvent.from_json(raw["data"])
                if event.seq <= after_seq:
                    continue
                yield event
        finally:
            await pubsub.unsubscribe(channel)
            await pubsub.aclose()

    async def current_seq(self, document_id: UUID) -> int:
        """读当前序号，不递增。文档从未发布过任何事件时计数器 key 不存在，返回 0。"""
        raw = await self._client.get(seq_key(document_id))
        return int(raw) if raw is not None else 0

    async def aclose(self) -> None:
        await self._client.aclose()


def progress_percent(completed_count: int, question_total: int | None) -> int:
    """识题进度百分比——快照（``load_snapshot``）与逐题事件（``persist_question`` 发的
    ``question`` 事件）共用这一个公式，两条路径给前端的数字才不会各算各的。

    ``question_total`` 为空（还不知道总题数）时是 0 而不是除零；``min(100, …)`` 兜底重跑/
    去重导致完成数超过总数的边缘情况，展示层不该出现 120%。
    """
    if not question_total:
        return 0
    return min(100, round(completed_count / question_total * 100))


async def load_snapshot(
    session: AsyncSession, tenant_id: UUID, document_id: UUID, *, seq: int = 0
) -> ProgressSnapshot:
    """一条 join ``document_jobs``/``documents``/``tenant_settings`` 的查询，读出

    某个文档识别任务的权威快照。调用方必须先完成租户归属校验（brief「租户隔离是结构性的，
    且强制两次」的第二层：``TenantRepository(session, ctx.tenant_id).get(document_id)``
    先确认这份文档属于当前租户，不属于就是 404，连快照都不读）——这里的
    ``DocumentJob.tenant_id == tenant_id`` 只是第二道防线（结构性隔离的第一层是频道名,
    见 ``events.py``），不是唯一防线；文档/任务不存在或不属于该租户时 ``.one()`` 会抛
    ``sqlalchemy.exc.NoResultFound``，转译成 404 是调用方的职责，不在这个函数里做。

    ``seq``：这个函数只读数据库，拿不到 Redis 计数器的当前值——调用方（T15）需要自己先
    ``seq0 = await bus.current_seq(document_id)``，再把它传进来
    （``load_snapshot(session, tenant_id, document_id, seq=seq0)``），这里原样塞进返回的
    ``ProgressSnapshot.seq``。默认 0 只是"调用方还没打算要这个字段"时的占位，不代表
    "确实还没有任何事件发生过"。

    ``percent``：``question_total`` 为 ``None``（还没开始识别，甚至还不知道总题数）时是
    0，不是除零错误；否则 ``min(100, round(completed_count / question_total * 100))``——
    ``min(100, ...)`` 兜底 ``completed_question_numbers`` 因为重跑/去重出现的边缘情况
    （理论上不该超过 question_total，但展示层的百分比不应该因为一次数据异常显示 120%）。
    """
    row = (
        await session.execute(
            select(
                DocumentJob.status,
                DocumentJob.attempt,
                DocumentJob.next_attempt_at,
                DocumentJob.last_error,
                DocumentJob.question_total,
                DocumentJob.completed_question_numbers,
                DocumentJob.stream_phase,
                DocumentJob.stream_message,
                DocumentJob.lease_expires_at,
                DocumentJob.updated_at,
                Document.status.label("document_status"),
                TenantSettings.extraction_paused,
                TenantSettings.extraction_pause_reason,
                TenantSettings.extraction_failure_streak,
            )
            .select_from(DocumentJob)
            .join(Document, Document.id == DocumentJob.document_id)
            .outerjoin(TenantSettings, TenantSettings.tenant_id == DocumentJob.tenant_id)
            .where(DocumentJob.document_id == document_id, DocumentJob.tenant_id == tenant_id)
        )
    ).mappings().one()

    completed_numbers: list[dict[str, str]] = [
        dict(marker) for marker in row["completed_question_numbers"] or ()
    ]
    completed_count = len(completed_numbers)
    question_total = row["question_total"]
    percent = progress_percent(completed_count, question_total)

    lease_expires_at = row["lease_expires_at"]
    worker_alive = lease_expires_at is not None and lease_expires_at > now()

    return ProgressSnapshot(
        document_id=document_id,
        job_status=row["status"],
        document_status=row["document_status"],
        phase=row["stream_phase"],
        message=row["stream_message"],
        attempt=row["attempt"],
        max_attempts=settings.extraction_max_attempts,
        next_attempt_at=row["next_attempt_at"],
        last_error=row["last_error"],
        question_total=question_total,
        completed_question_numbers=completed_numbers,
        completed_count=completed_count,
        percent=percent,
        lease_expires_at=lease_expires_at,
        worker_alive=worker_alive,
        paused=bool(row["extraction_paused"]),
        pause_reason=row["extraction_pause_reason"],
        failure_streak=row["extraction_failure_streak"] or 0,
        seq=seq,
        updated_at=row["updated_at"],
    )


__all__ = ["ProgressBus", "load_snapshot", "progress_percent"]
