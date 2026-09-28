"""``grading_runs`` 的租约状态机：领取（claim）、断言（assert）、续租（renew）、释放（release）。

docs/plan/13 R5/R7，Task 6a。**照抄** 08 的 ``lease.py``（``document_jobs``）再换表换列——不复用它：08 的每一条
SQL 都写死了 ``document_jobs``/``tenant_settings.extraction_*``，参数化表名只会换来一套既不像 08 也测不全的
拼接 SQL。两份 SQL 将来若漂移，各自的集成测试（``test_lease.py`` / ``test_grading_lease.py``）会分别发现。
全系统只有本模块与 ``grading_maintenance.py`` 往 ``grading_runs`` 写租约字段。

照抄的四条规则（理由见 ``lease.py`` 模块 docstring，这里不重复）：

1. **``:now`` 是绑定参数**，SQL 文本里没有 ``now()``；``lease_expires_at`` 在 Python 侧算好
   整个 datetime 再绑定。
2. **租约有效判 ``>``**：恰好在 ``:now`` 到期的就是过期——``assert``、``renew``、``claim`` 的
   容量计数三处同一口径。
3. **咨询锁是 ``claim`` 发给数据库的第一条语句**：同一租户的**不同**运行被两个 worker 同时领取
   时，只有它能把「这个租户还剩几个名额」串行化。锁键是
   ``hashtextextended('grading:' || tenant_id, 0)``——与识题的 ``hashtextextended(tenant_id, 0)``
   不是同一把：两条队列的容量各算各的（R6），没有理由让同一租户的识题领取去等批改领取。子查询
   查不到行时整条语句得 NULL、不加锁（两个函数都是 strict），随后的 UPDATE 自然 0 行。
4. **``assert`` 用阻塞的 ``FOR UPDATE``**：等同一行的健康写者（心跳）结束再判，不把「有人在写」
   误报成「租约丢了」；行锁持有到调用方事务结束，所以回收器（``SKIP LOCKED``）会跳过一个正在写
   的健康 worker。

与 08 的差异（都是 ``grading_runs`` 的形状决定的）：没有 ``priority``/``stream_phase``/
``question_total``；``renew`` 的租约长度固定取 ``settings.grading_lease_seconds``（签名里没有
``lease_seconds``——批改只有一种租约）；``release`` 返回 bool（是否真的释放了一行）而不是行数。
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
    """同 ``lease._rowcount``：DML 的运行时结果是 ``CursorResult``，静态类型却是通用 ``Result``。"""
    return cast("CursorResult[Any]", result).rowcount or 0


@dataclass(frozen=True, slots=True)
class ClaimedGradingRun:
    run_id: UUID
    tenant_id: UUID
    submission_id: UUID
    attempt: int
    model_profile_id: UUID | None


# ── claim_grading_run ────────────────────────────────────────────────

#: 必须是 claim 的第一条语句（规则 3）。
_ADVISORY_LOCK_SQL = text(
    """
    SELECT pg_advisory_xact_lock(
             hashtextextended(
               (SELECT 'grading:' || tenant_id::text FROM grading_runs WHERE id = :run_id),
               0
             )
           )
    """
)

#: 领取条件：目标行是 queued；租户没有暂停**批改**（``grading_paused``，识题暂停不挡）；租户批改并发上限减去
#: 「running 且租约仍有效」的行数还有余量。三个子查询在咨询锁保护下的同一条 UPDATE 里——READ COMMITTED 下
#: 这条语句的快照取在拿到锁之后，看得见前一个持锁事务已提交的领取。
_CLAIM_SQL = text(
    """
    UPDATE grading_runs AS r
       SET status = 'running',
           lease_owner = :worker_id,
           lease_expires_at = :lease_expires_at,
           attempt = r.attempt + 1,
           updated_at = :now
     WHERE r.id = :run_id
       AND r.status = 'queued'
       AND NOT COALESCE(
             (SELECT ts.grading_paused FROM tenant_settings ts WHERE ts.tenant_id = r.tenant_id),
             FALSE
           )
       AND (
             COALESCE(
               (SELECT ts.grading_concurrency FROM tenant_settings ts WHERE ts.tenant_id = r.tenant_id),
               :default_concurrency
             )
             - (
                 SELECT count(*)
                   FROM grading_runs AS active
                  WHERE active.tenant_id = r.tenant_id
                    AND active.status = 'running'
                    AND active.lease_expires_at > :now
               )
           ) > 0
    RETURNING r.id, r.tenant_id, r.submission_id, r.attempt, r.model_profile_id
    """
)


async def claim_grading_run(
    session: AsyncSession, *, run_id: UUID, worker_id: str, now: datetime
) -> ClaimedGradingRun | None:
    """领取一条批改运行的租约：``queued → running``、写租约、``attempt + 1``。

    返回 None = 领不到（不是 queued / 租户批改已暂停 / 没有名额 / 运行不存在）——调用方干净返回，
    不重试、不改状态（分发器下一跳会再发信号）。
    """
    await session.execute(_ADVISORY_LOCK_SQL, {"run_id": run_id})

    result = await session.execute(
        _CLAIM_SQL,
        {
            "run_id": run_id,
            "worker_id": worker_id,
            "now": now,
            "lease_expires_at": now + timedelta(seconds=settings.grading_lease_seconds),
            "default_concurrency": settings.grading_default_concurrency,
        },
    )
    row = result.first()
    if row is None:
        return None
    return ClaimedGradingRun(
        run_id=row.id,
        tenant_id=row.tenant_id,
        submission_id=row.submission_id,
        attempt=row.attempt,
        model_profile_id=row.model_profile_id,
    )


# ── assert_grading_lease ─────────────────────────────────────────────

_ASSERT_LEASE_SQL = text(
    """
    SELECT id
      FROM grading_runs
     WHERE id = :run_id
       AND status = 'running'
       AND lease_owner = :worker_id
       AND lease_expires_at > :now
       FOR UPDATE
    """
)


async def assert_grading_lease(session: AsyncSession, *, run_id: UUID, worker_id: str, now: datetime) -> None:
    """断言租约仍归 ``worker_id`` 且未到期，否则抛 ``LeaseLostError``。

    每一次代表这条运行的写入（逐题落分、收尾、失败记录）都先调它，并与写入同一个事务——行锁一直持有到
    写入提交，回收器在这期间 ``SKIP LOCKED`` 跳过这行，不会在「断言通过」与「写入」之间把租约收走。
    """
    result = await session.execute(_ASSERT_LEASE_SQL, {"run_id": run_id, "worker_id": worker_id, "now": now})
    if result.first() is None:
        raise LeaseLostError()


# ── renew_grading_lease ──────────────────────────────────────────────

_RENEW_LEASE_SQL = text(
    """
    UPDATE grading_runs
       SET lease_expires_at = :lease_expires_at,
           updated_at = :now
     WHERE id = :run_id
       AND status = 'running'
       AND lease_owner = :worker_id
       AND lease_expires_at > :now
    """
)


async def renew_grading_lease(session: AsyncSession, *, run_id: UUID, worker_id: str, now: datetime) -> bool:
    """心跳续租：新到期时间 = ``now + grading_lease_seconds``（从心跳时刻重新起算，不在旧值上累加）。

    返回 False = 租约已丢（到期 / 被回收 / 被别人接管），心跳据此取消宿主任务。
    """
    result = await session.execute(
        _RENEW_LEASE_SQL,
        {
            "run_id": run_id,
            "worker_id": worker_id,
            "now": now,
            "lease_expires_at": now + timedelta(seconds=settings.grading_lease_seconds),
        },
    )
    return _rowcount(result) > 0


# ── release_grading_lease ────────────────────────────────────────────

_RELEASE_LEASE_SQL = text(
    """
    UPDATE grading_runs
       SET status = 'queued',
           lease_owner = NULL,
           lease_expires_at = NULL,
           attempt = GREATEST(attempt - 1, 0),
           updated_at = :now
     WHERE id = :run_id
       AND status = 'running'
       AND lease_owner = :worker_id
    """
)


async def release_grading_lease(
    session: AsyncSession, *, run_id: UUID, worker_id: str, now: datetime
) -> bool:
    """优雅退出（SIGTERM 后 ``on_shutdown`` 调）：``running → queued``、清租约、``attempt - 1``（不小于 0）。

    同 08 的两点：回 ``queued`` 不回 ``retry_wait``——下一跳分发就能接管，这是优雅退出相对「等租约自然过期」
    的好处；``attempt`` 退回去——计划内重启不该吃掉一次重试机会（``GRADING_MAX_ATTEMPTS`` 只有 5 次）。
    不看 ``lease_expires_at``：自己名下、仍是 running 的行就还给队列，哪怕租约刚好过期（回收器还没来）。
    重复释放、或已不归自己：``WHERE`` 让它变成 0 行的 no-op。返回是否真的释放了一行（``on_shutdown``
    据此计「已释放 N 个」）。
    """
    result = await session.execute(_RELEASE_LEASE_SQL, {"run_id": run_id, "worker_id": worker_id, "now": now})
    return _rowcount(result) > 0


__all__ = [
    "ClaimedGradingRun",
    "assert_grading_lease",
    "claim_grading_run",
    "release_grading_lease",
    "renew_grading_lease",
]
