"""``document_jobs`` 的租约状态机：领取（claim）、断言（assert）、续租（renew）、

释放（release）。docs/rebuild/08 §2.3/2.4 的并发核心，全系统只有这一个模块允许
往 ``document_jobs`` 写租约字段。

## 时钟纪律

每一条 SQL 都把 ``jianti_core.time.now()`` 的结果当 ``:now`` 绑定参数传进来，
**绝不**在 SQL 文本里写 ``now()``/``CURRENT_TIMESTAMP``——Postgres 的 ``now()``
在事务开始时就被冻结，会让长事务与「控制时间做测试」两者都静默失真
（见 docs/rebuild/04 R4「时间戳整体审计」）。同理，``lease_expires_at`` 一律在
Python 侧算好整个 datetime 再绑定，SQL 里不做 ``:now + interval`` 这类算术。

## 租约有效性比较：``>`` 不是 ``>=``

正好在 ``:now`` 到期的租约就是已过期——``assert_lease``、``renew_lease``、
``claim_job`` 的容量计数子查询三处口径必须一致，任何一处松成 ``>=`` 都会让一个
刚过期的僵尸 worker 的写入被放行，或者让它继续占用租户并发配额。

## 为什么 ``claim_job`` 第一条语句是咨询锁

两个 worker 同时领取**同一租户的不同文档**时，如果没有咨询锁，两次事务各自用
自己的 MVCC 快照独立算出"还有容量"，会双双领取——``UPDATE ... WHERE`` 天然带的
行锁在这里无效，因为它们锁的是不同的行，谁都不会等谁。
``pg_advisory_xact_lock(hashtextextended(tenant_id::text, 0))`` 把"这个租户还有
多少并发余量"这个判断按租户串行化（不同租户仍然完全并行跑），且绑定在当前事务上，
COMMIT/ROLLBACK 自动释放——崩溃的 worker 不会把整个租户的调度卡死。

这个函数只拿到 ``document_id``，没有 ``tenant_id`` 参数，所以咨询锁语句本身用一个
子查询从 ``document_jobs`` 读出 ``tenant_id``（``hashtextextended``/
``pg_advisory_xact_lock`` 都是 strict 函数，子查询查不到行时整条语句返回 NULL、
不加锁，不报错——后续的 UPDATE 自然因为找不到匹配行而返回 0 行，与"领不到"是
同一个结果，调用方不需要特殊处理文档不存在这种情况）。**这必须是函数里第一条
真正发给数据库的语句**——放在任何一次容量读取之后都会让锁形同虚设。

## ``assert_lease`` 为什么用阻塞的 ``FOR UPDATE`` 而不是 ``SKIP LOCKED``

它要等同一行的并发写者（心跳续租、正常业务写入）结束后重新判定租约是否有效，
而不是把"有人正在写这一行"误报成"租约丢了"。这把行锁一直持有到调用方的事务
结束，这正是回收器（后续任务用 ``SKIP LOCKED`` 扫描过期租约）会跳过一个正在写、
健康的 worker 的原因——回收器与健康 worker 不应该互相干扰。

## 本模块不做的事

``MAX_ATTEMPTS``/``extraction_max_attempts`` 的"任务是否已耗尽重试次数"判断
不在这里——那是调度/回收逻辑（后续任务）的职责，本模块只做租约的领取/断言/
续租/释放四件事，不做任何关于"这个任务该不该继续重试"的判断。
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any, cast
from uuid import UUID

from sqlalchemy import CursorResult, text
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_core.config import settings
from jianti_core.errors import LeaseLostError


def _rowcount(result: object) -> int:
    """``AsyncSession.execute()`` 的静态类型是通用的 ``Result[Any]``，但一条 DML

    语句实际执行后拿到的运行时对象总是 ``CursorResult``，才有 ``.rowcount``——
    与 ``jianti_adapters.admin.repairs._rowcount`` 同一个理由，这里独立一份避免
    跨模块耦合到一个内部辅助函数上。
    """
    return cast("CursorResult[Any]", result).rowcount or 0


@dataclass(frozen=True, slots=True)
class ClaimedJob:
    document_id: UUID
    tenant_id: UUID
    profile_id: UUID | None
    attempt: int
    lease_owner: str
    lease_expires_at: datetime
    question_total: int | None


# ── claim_job ─────────────────────────────────────────────────────────

#: 必须是 claim_job 发给数据库的第一条语句——按租户把"还有多少并发余量"这个判断
#: 串行化。tenant_id 从 document_jobs 里用子查询读出（函数只拿到 document_id）。
_ADVISORY_LOCK_SQL = text(
    """
    SELECT pg_advisory_xact_lock(
             hashtextextended(
               (SELECT tenant_id::text FROM document_jobs WHERE document_id = :document_id),
               0
             )
           )
    """
)

#: 领取条件：目标行必须是 queued；租户没有暂停识别；租户并发上限减去"当前 processing
#: 且租约仍然有效（lease_expires_at > :now）"的行数，还有余量。三个子查询都在咨询锁
#: 保护下的同一条 UPDATE 语句里，与其它事务串行执行，不会看到过期的容量快照。
_CLAIM_SQL = text(
    """
    UPDATE document_jobs AS j
       SET status = 'processing',
           lease_owner = :worker_id,
           lease_expires_at = :lease_expires_at,
           attempt = j.attempt + 1,
           updated_at = :now
     WHERE j.document_id = :document_id
       AND j.status = 'queued'
       AND NOT COALESCE(
             (SELECT ts.extraction_paused FROM tenant_settings ts WHERE ts.tenant_id = j.tenant_id),
             FALSE
           )
       AND (
             COALESCE(
               (SELECT ts.extraction_concurrency FROM tenant_settings ts WHERE ts.tenant_id = j.tenant_id),
               :default_concurrency
             )
             - (
                 SELECT count(*)
                   FROM document_jobs AS active
                  WHERE active.tenant_id = j.tenant_id
                    AND active.status = 'processing'
                    AND active.lease_expires_at > :now
               )
           ) > 0
    RETURNING
      j.document_id, j.tenant_id, j.profile_id, j.attempt,
      j.lease_owner, j.lease_expires_at, j.question_total
    """
)


async def claim_job(
    session: AsyncSession,
    document_id: UUID,
    *,
    worker_id: str,
    now: datetime,
) -> ClaimedJob | None:
    """领取一个 document_job 的租约。

    零行返回 = 领不到（不是 queued / 租户暂停 / 无容量 / 被别的连接锁住）——
    调用方干净返回，不重试、不改状态。
    """
    await session.execute(_ADVISORY_LOCK_SQL, {"document_id": document_id})

    lease_expires_at = now + timedelta(seconds=settings.extraction_lease_seconds)
    result = await session.execute(
        _CLAIM_SQL,
        {
            "document_id": document_id,
            "worker_id": worker_id,
            "now": now,
            "lease_expires_at": lease_expires_at,
            "default_concurrency": settings.extraction_default_concurrency,
        },
    )
    row = result.first()
    if row is None:
        return None
    return ClaimedJob(
        document_id=row.document_id,
        tenant_id=row.tenant_id,
        profile_id=row.profile_id,
        attempt=row.attempt,
        lease_owner=row.lease_owner,
        lease_expires_at=row.lease_expires_at,
        question_total=row.question_total,
    )


# ── assert_lease ──────────────────────────────────────────────────────

_ASSERT_LEASE_SQL = text(
    """
    SELECT attempt
      FROM document_jobs
     WHERE document_id = :document_id
       AND status = 'processing'
       AND lease_owner = :worker_id
       AND lease_expires_at > :now
       FOR UPDATE
    """
)


async def assert_lease(session: AsyncSession, document_id: UUID, worker_id: str, *, now: datetime) -> int:
    """断言租约仍然有效，返回当前 attempt。租约已失效则抛 ``LeaseLostError``。

    阻塞的 ``FOR UPDATE``（不是 ``SKIP LOCKED``）：必须等同一行的并发写者结束后
    重新判定，而不是把"有人正在写"误报成"租约丢了"。
    """
    result = await session.execute(
        _ASSERT_LEASE_SQL, {"document_id": document_id, "worker_id": worker_id, "now": now}
    )
    row = result.first()
    if row is None:
        raise LeaseLostError()
    return int(row.attempt)


# ── renew_lease ───────────────────────────────────────────────────────

_RENEW_LEASE_SQL = text(
    """
    UPDATE document_jobs
       SET lease_expires_at = :lease_expires_at,
           updated_at = :now
     WHERE document_id = :document_id
       AND status = 'processing'
       AND lease_owner = :worker_id
       AND lease_expires_at > :now
    """
)


async def renew_lease(
    session: AsyncSession,
    document_id: UUID,
    worker_id: str,
    *,
    now: datetime,
    lease_seconds: int,
) -> bool:
    """心跳续租。单行 UPDATE，返回是否续租成功（0 行 = 租约已丢）。

    新的 ``lease_expires_at`` 是 ``now + lease_seconds``（心跳时刻重新起算，不是在
    旧的到期时间上累加）——与旧系统 ``lib/job-lease.ts`` 的 ``renewDocumentLease``
    同一语义：调用方每次心跳都传一个全新算好的到期时间。
    """
    lease_expires_at = now + timedelta(seconds=lease_seconds)
    result = await session.execute(
        _RENEW_LEASE_SQL,
        {
            "document_id": document_id,
            "worker_id": worker_id,
            "now": now,
            "lease_expires_at": lease_expires_at,
        },
    )
    return _rowcount(result) > 0


# ── release_lease ─────────────────────────────────────────────────────

_RELEASE_LEASE_SQL = text(
    """
    UPDATE document_jobs
       SET status = 'queued',
           lease_owner = NULL,
           lease_expires_at = NULL,
           attempt = GREATEST(attempt - 1, 0),
           updated_at = :now
     WHERE document_id = :document_id
       AND status = 'processing'
       AND lease_owner = :worker_id
    """
)


async def release_lease(session: AsyncSession, document_id: UUID, worker_id: str, *, now: datetime) -> int:
    """优雅释放（worker 正常关闭时主动调用，不是租约过期）。

    返回 1 表示释放了一个租约的行，0 表示没有（该 worker 当前不持有这个文档的
    租约——可能已经被别的机制回收，双重释放必须是安全的 no-op：``WHERE status =
    'processing' AND lease_owner = :worker_id`` 这个条件本身就让第二次调用变成
    0 行）。

    两个刻意的设计点：

    1. 状态回到 ``'queued'`` 不是 ``'retry_wait'``——下一跳调度（≤1 秒）就能接管，
       这正是"优雅退出"相对"租约自然过期"应该带来的好处（否则等 90 秒跟没优雅
       退出一样）。
    2. ``attempt`` 做 ``GREATEST(attempt - 1, 0)``——计划内重启不该消耗教师的 8 次
       重试机会。这条刻意与租约过期回收不同（过期回收保留 attempt 的增量，照搬
       旧系统语义）：一次干净的主动重启不是一次失败。
    """
    result = await session.execute(
        _RELEASE_LEASE_SQL,
        {"document_id": document_id, "worker_id": worker_id, "now": now},
    )
    return _rowcount(result)
