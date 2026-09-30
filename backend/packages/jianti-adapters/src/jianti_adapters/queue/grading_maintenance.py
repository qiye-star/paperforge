"""``grading_runs`` 的维护与分发 SQL：过期租约回收、到点重试提升、容量感知的可分发选择、
失败记录与租户熔断、恢复。docs/plan/13 R5/R6/R7/R20，Task 6a。

照抄 08 的 ``maintenance.py`` 再换表换列（为什么另起一套而不参数化 08 的 SQL，见
``grading_lease.py`` 模块 docstring）。照抄的规则：``:now`` 是绑定参数；租约有效判 ``>``
（所以回收判 ``<=``）；批量改写先用 ``FOR UPDATE SKIP LOCKED`` 的 CTE 选出这一批主键——
回收器 / 提升器跳过被健康 worker（``assert_grading_lease`` 的阻塞 ``FOR UPDATE``）锁着的行，
互不等待；``select_dispatchable_grading_runs`` 零锁、只读 MVCC 快照，真正的准入仍是
``claim_grading_run`` 的咨询锁。

## 与 08 的差异

- **没有 park / paused 态**（R7）：批改熔断只置 ``tenant_settings.grading_paused``，运行停在
  原状态（queued / retry_wait），由 ``claim``/``select_dispatchable`` 的暂停判断挡住；
  ``resume_grading`` 因此只清配置行，不重排运行。
- **最大尝试次数由调用方传入**（控制者裁定）：常量 ``GRADING_MAX_ATTEMPTS = 5`` 在
  ``jianti_domains.teaching.grading``，adapters 的队列模块不 import 教学领域；
  ``task_retry.should_pause`` 写死的是识题的 8，这里按传入值判（``attempt >= max_attempts``，
  与 08 回收器同一口径）。
- **回收按退避表排下一次**（Task 6a 说明）：08 的回收器把 ``next_attempt_at`` 置成 ``now``
  （立即可领）；批改按 ``task_retry.BACKOFF_SECONDS`` 的第 ``attempt`` 档（不加抖动——一批过期
  租约本来就按各自的到期时刻错开）。每档的绝对时刻在 Python 侧算好、作为 ``timestamptz[]``
  数组绑定，SQL 里只做下标，不做时间算术。
- **运行失败即把提交从 ai_grading 转 ai_graded**（R20）：回收器判 failed 与
  ``record_grading_failure`` 判 failed 两条路径都在同一条语句 / 同一事务里完成，提交不会停在
  「批改中」。只转状态、不重算总分与复核态——那是 ``teaching.submission_service.
  recompute_submission`` 的事（Task 5），它对 ai_graded 可重算。只转 ``status = 'ai_grading'``
  的提交：已被别的路径推进的不碰。

## 加锁顺序

``record_grading_failure``：``grading_runs`` 行（阻塞 ``FOR UPDATE``，即租约断言）→
``submissions`` 行（失败时）→ ``tenant_settings`` 行（熔断）。回收器：``grading_runs``
（``SKIP LOCKED``）→ ``submissions``。其它同时写这三张表的路径（逐题落分、收尾、教师「重新
自动给分」）照同一顺序先锁运行再锁提交，就不会与这里成环；顺序相反时 PostgreSQL 会检出死锁并
中止其中一方（不会挂死），但应当避免。
"""

from __future__ import annotations

import secrets
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any, Final, cast
from uuid import UUID

from sqlalchemy import CursorResult, text
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.enums import ExtractionRunStatus
from jianti_adapters.queue.circuit import (
    GRADING_CIRCUIT,
    clear_circuit_pause,
    record_circuit_failure,
    reset_circuit_failure_streak,
)
from jianti_core.config import settings
from jianti_core.errors import GradingOutputInvalidError, JiantiError, LeaseLostError
from jianti_core.time import now as current_time
from jianti_domains.task_retry import BACKOFF_SECONDS, retry_delay_seconds

#: 教师可见（批改台「自动给分失败：{原因}」）——界面文案不写「AI」。
GRADING_INTERRUPTED_MESSAGE: Final = "批改进程中断，等待自动恢复"
GRADING_MAX_ATTEMPTS_EXCEEDED_MESSAGE: Final = "批改进程反复中断，已达最大重试次数，自动给分失败"

#: ``grading_runs.error`` 的截断长度——与熔断文案同一上限，模型报错偶尔会带一整段响应体。
_ERROR_MAX_CHARS: Final = 1000


@dataclass(frozen=True, slots=True)
class ReapedGradingRun:
    """一条被回收的运行（控制者裁定，6a 修复轮）。``status`` 是回收后的 ``retry_wait`` 或 ``failed``。

    调用方（``grading_dispatch_tick``，Task 6c）拿它做两件回收 SQL 做不了的事：给变成 ``failed`` 的提交调
    ``recompute_submission``（总分与 R3 复核态），以及清掉 ``grade:{run_id}`` 残留的 arq 键（worker 被 SIGKILL
    时 arq 自己的清理跑不到，同 08 的 ``clear_stale_dispatch_keys``）。
    """

    run_id: UUID
    tenant_id: UUID
    submission_id: UUID
    status: ExtractionRunStatus


# ── reap_grading_leases ──────────────────────────────────────────────

_REAP_SQL = text(
    """
    WITH candidates AS (
        SELECT id
          FROM grading_runs
         WHERE status = 'running'
           AND lease_expires_at <= :now
         ORDER BY lease_expires_at
         LIMIT :batch
           FOR UPDATE SKIP LOCKED
    ),
    reaped AS (
        UPDATE grading_runs AS r
           SET status = CASE WHEN r.attempt >= :max_attempts THEN 'failed' ELSE 'retry_wait' END,
               next_attempt_at = CASE
                   WHEN r.attempt >= :max_attempts THEN NULL
                   ELSE (CAST(:due_times AS timestamptz[]))[LEAST(GREATEST(r.attempt, 1), :due_count)]
               END,
               lease_owner = NULL,
               lease_expires_at = NULL,
               error = CASE WHEN r.attempt >= :max_attempts
                            THEN :failed_message ELSE :interrupted_message END,
               error_code = NULL,
               finished_at = CASE WHEN r.attempt >= :max_attempts THEN :now ELSE NULL END,
               updated_at = :now
          FROM candidates AS c
         WHERE r.id = c.id
        RETURNING r.id, r.tenant_id, r.submission_id, r.status
    ),
    graded AS (
        UPDATE submissions AS s
           SET status = 'ai_graded',
               updated_at = :now
          FROM reaped
         WHERE reaped.status = 'failed'
           AND s.id = reaped.submission_id
           AND s.status = 'ai_grading'
        RETURNING s.id
    )
    SELECT id, tenant_id, submission_id, status FROM reaped ORDER BY id
    """
)


def _backoff_due_times(now: datetime) -> list[datetime]:
    """退避表每一档的绝对到期时刻（下标 = attempt，从 1 起）。不加抖动：``rnd = 0``。"""
    return [
        now + timedelta(seconds=retry_delay_seconds(attempt, retry_after_seconds=None, rnd=0.0))
        for attempt in range(1, len(BACKOFF_SECONDS) + 1)
    ]


async def reap_grading_leases(
    session: AsyncSession, *, now: datetime, max_attempts: int, batch: int = 500
) -> list[ReapedGradingRun]:
    """过期的 running 租约：``attempt < max_attempts`` → ``retry_wait``（``next_attempt_at``
    按退避表第 attempt 档）；否则 → ``failed``，并把 ai_grading 的提交转 ai_graded（R20）。
    返回这一跳回收的运行（按 run_id 排序，见 ``ReapedGradingRun``）。

    ``attempt`` 不再加一（claim 时已经加过）——回收只是承认这次尝试没有结果。
    ``lease_expires_at == now`` 算过期（``assert``/``renew`` 判 ``>``，这里判 ``<=``，两边互补、没有缝）。
    """
    due_times = _backoff_due_times(now)
    result = await session.execute(
        _REAP_SQL,
        {
            "now": now,
            "max_attempts": max_attempts,
            "batch": batch,
            "due_times": due_times,
            "due_count": len(due_times),
            "interrupted_message": GRADING_INTERRUPTED_MESSAGE,
            "failed_message": GRADING_MAX_ATTEMPTS_EXCEEDED_MESSAGE,
        },
    )
    return [
        ReapedGradingRun(
            run_id=row.id,
            tenant_id=row.tenant_id,
            submission_id=row.submission_id,
            status=ExtractionRunStatus(row.status),
        )
        for row in result
    ]


# ── promote_due_grading_runs ─────────────────────────────────────────

_PROMOTE_SQL = text(
    """
    WITH candidates AS (
        SELECT id
          FROM grading_runs
         WHERE status = 'retry_wait'
           AND next_attempt_at <= :now
         ORDER BY next_attempt_at
         LIMIT :batch
           FOR UPDATE SKIP LOCKED
    )
    UPDATE grading_runs AS r
       SET status = 'queued',
           next_attempt_at = NULL,
           updated_at = :now
      FROM candidates AS c
     WHERE r.id = c.id
    """
)


async def promote_due_grading_runs(session: AsyncSession, *, now: datetime, batch: int = 500) -> int:
    """到点（``next_attempt_at <= now``）的 ``retry_wait`` → ``queued``，返回提升的行数。

    不像 08 的 ``promote_due_jobs`` 那样在这里二次检查「是否已耗尽次数」：批改的 ``retry_wait``
    只由 ``reap_grading_leases`` 与 ``record_grading_failure`` 写入，两处都已在
    ``attempt >= max_attempts`` 时直接判 failed，进得了 ``retry_wait`` 的行 attempt 一定还有余量
    （签名里也因此没有 ``max_attempts``）。``queued_at`` 不改——重试的运行按最初入队的先后排队，
    不被后来者挤到队尾。暂停租户的运行照样提升：领取与分发会挡住它们。
    """
    result = await session.execute(_PROMOTE_SQL, {"now": now, "batch": batch})
    return cast("CursorResult[Any]", result).rowcount or 0


# ── select_dispatchable_grading_runs ─────────────────────────────────

#: 与 08 ``_SELECT_DISPATCHABLE_SQL`` 同形：容量 = ``clamp(grading_concurrency ?? 默认, 1, 100)``
#: 减去 running 且租约有效的行数；暂停租户、停用 / 软删除的租户（终审 I3：否则它们的 queued 行被 worker 入口
#: 短路后原样留下，一跳接一跳地占满 limit）整个从 ``capacity`` 里消失。没有 ``priority``——每个
#: 租户内、以及跨租户的截断都按 ``queued_at, id``（``id`` 兜底同一时刻入队的运行，让结果稳定）。
#: 1/100 的钳位是结构性不变量（与 ``ck_tenant_settings_grading_concurrency_range`` 逐字一致），
#: 直接写字面量。
_SELECT_DISPATCHABLE_SQL = text(
    """
    WITH queued_tenants AS (
        SELECT DISTINCT tenant_id
          FROM grading_runs
         WHERE status = 'queued'
    ),
    active_counts AS (
        SELECT tenant_id, count(*) AS active_count
          FROM grading_runs
         WHERE status = 'running'
           AND lease_expires_at > :now
         GROUP BY tenant_id
    ),
    capacity AS (
        SELECT qt.tenant_id,
               GREATEST(
                 0,
                 GREATEST(1, LEAST(COALESCE(ts.grading_concurrency, :default_concurrency), 100))
                 - COALESCE(ac.active_count, 0)
               ) AS headroom
          FROM queued_tenants AS qt
          JOIN tenants AS t ON t.id = qt.tenant_id
          LEFT JOIN tenant_settings AS ts ON ts.tenant_id = qt.tenant_id
          LEFT JOIN active_counts AS ac ON ac.tenant_id = qt.tenant_id
         WHERE NOT COALESCE(ts.grading_paused, FALSE)
           AND t.status = 'active'
           AND t.deleted_at IS NULL
    ),
    ranked AS (
        SELECT r.tenant_id, r.id, r.queued_at,
               row_number() OVER (PARTITION BY r.tenant_id ORDER BY r.queued_at ASC, r.id ASC) AS rn
          FROM grading_runs AS r
          JOIN capacity AS c ON c.tenant_id = r.tenant_id
         WHERE r.status = 'queued' AND c.headroom > 0
    )
    SELECT ranked.tenant_id, ranked.id
      FROM ranked
      JOIN capacity AS c ON c.tenant_id = ranked.tenant_id
     WHERE ranked.rn <= c.headroom
     ORDER BY ranked.queued_at ASC, ranked.id ASC
     LIMIT :limit
    """
)


async def select_dispatchable_grading_runs(
    session: AsyncSession, *, now: datetime, limit: int
) -> list[tuple[UUID, UUID]]:
    """只读、零锁的可分发候选 ``(tenant_id, run_id)``：排除批改暂停的租户（识题暂停不影响），尊重每个租户的
    ``grading_concurrency`` 余量，按 ``queued_at, id`` 排序、最多 ``limit`` 条。

    同 08：``limit`` 限的是这一跳总共发多少个信号，不是租户间公平——截断作用在跨租户的全局排序上；被挤掉的租户
    下一跳（≤1 秒）就有机会，真正的准入闸门是 ``claim_grading_run``。
    """
    result = await session.execute(
        _SELECT_DISPATCHABLE_SQL,
        {"now": now, "default_concurrency": settings.grading_default_concurrency, "limit": limit},
    )
    return [(row.tenant_id, row.id) for row in result]


# ── record_grading_failure（R20）──────────────────────────────────────

#: 失败记录也是「代表这条运行的一次写入」，第一句就是租约断言（与 ``assert_grading_lease`` 同一条件）：
#: 一个租约早已过期、运行已被回收再被别人领走的僵尸 worker，不能把别人的 running 改成 retry_wait / failed，
#: 也不能替别人往熔断计数上加一。行锁持有到调用方事务结束。
_LOCK_HELD_RUN_SQL = text(
    """
    SELECT tenant_id, submission_id, attempt
      FROM grading_runs
     WHERE id = :run_id
       AND status = 'running'
       AND lease_owner = :worker_id
       AND lease_expires_at > :now
       FOR UPDATE
    """
)

_RETRY_SQL = text(
    """
    UPDATE grading_runs
       SET status = 'retry_wait',
           next_attempt_at = :next_attempt_at,
           lease_owner = NULL,
           lease_expires_at = NULL,
           error = :error,
           error_code = :error_code,
           updated_at = :now
     WHERE id = :run_id
    """
)

_FAIL_SQL = text(
    """
    WITH failed AS (
        UPDATE grading_runs
           SET status = 'failed',
               next_attempt_at = NULL,
               lease_owner = NULL,
               lease_expires_at = NULL,
               error = :error,
               error_code = :error_code,
               finished_at = :now,
               updated_at = :now
         WHERE id = :run_id
        RETURNING submission_id
    )
    UPDATE submissions AS s
       SET status = 'ai_graded',
           updated_at = :now
      FROM failed
     WHERE s.id = failed.submission_id
       AND s.status = 'ai_grading'
    """
)


async def record_grading_failure(
    session: AsyncSession,
    *,
    run_id: UUID,
    worker_id: str,
    error: JiantiError,
    now: datetime,
    max_attempts: int,
) -> ExtractionRunStatus:
    """一次批改尝试失败的唯一落点：退避重试 / 判失败 / 记熔断。租约已不归 ``worker_id`` →
    ``LeaseLostError``、什么都不写。

    - 可重试且 ``attempt < max_attempts`` → ``retry_wait``，``next_attempt_at = now +
      retry_delay_seconds(attempt, Retry-After, 抖动)``（与识题同一张退避表；
      ``GradingOutputInvalidError`` 是 ``retryable = True``，走这一支）。
    - 不可重试（``quota_exceeded``、鉴权失败……）或 ``attempt >= max_attempts`` → ``failed``，
      提交 ai_grading → ai_graded（R20：已出结果的题分数原样保留，未出结果的等教师；客观题分数
      是另外落的，不受影响）。
    - 两种情况都记一次租户批改熔断（``GRADING_CIRCUIT``，阈值 ``settings.grading_circuit_threshold``）：
      连续失败到阈值 → ``grading_paused``；**绝不**碰 ``extraction_*``（R6）。已暂停的租户不再计数，
      但运行本身照常记账。**例外**：``GradingOutputInvalidError`` 不计熔断（终审 B-I2 裁定）——它是这一道题的
      模型输出写坏了（比如分段函数的 LaTeX 让兜底解析判无效），温度 0 下同一道题会反复坏，不是供应商故障；
      计进去的话一道题三次尝试就会暂停整个租户的批改队列。它照常退避重试、到上限判 failed。

    ``worker_id`` 不在 4.4 冻结签名里——是本任务加的必填参数：没有它就做不了租约断言，僵尸 worker
    会改写别人正在跑的运行（08 的失败路径同样先断言租约：``reconcile_document → repo.finalize``
    第一句是 ``assert_lease``）。

    返回运行的新状态（``RETRY_WAIT`` / ``FAILED``）：调用方据此在 ``FAILED`` 时调 ``recompute_submission``
    （本函数只把提交转 ai_graded，不重算总分与复核态）。
    """
    held = (
        await session.execute(_LOCK_HELD_RUN_SQL, {"run_id": run_id, "worker_id": worker_id, "now": now})
    ).first()
    if held is None:
        raise LeaseLostError()

    message = (error.message or error.default_message)[:_ERROR_MAX_CHARS]
    params = {"run_id": run_id, "now": now, "error": message, "error_code": error.code}
    attempt = int(held.attempt)

    if not error.retryable or attempt >= max_attempts:
        await session.execute(_FAIL_SQL, params)
        new_status = ExtractionRunStatus.FAILED
    else:
        delay = retry_delay_seconds(
            attempt,
            retry_after_seconds=error.retry_after_seconds,
            rnd=secrets.randbelow(1_000_000) / 1_000_000,
        )
        await session.execute(_RETRY_SQL, {**params, "next_attempt_at": now + timedelta(seconds=delay)})
        new_status = ExtractionRunStatus.RETRY_WAIT

    if not isinstance(error, GradingOutputInvalidError):
        await record_circuit_failure(
            session, held.tenant_id, columns=GRADING_CIRCUIT, last_error=message, now=now
        )
    return new_status


async def reset_grading_failure_streak(session: AsyncSession, *, tenant_id: UUID, now: datetime) -> None:
    """一次批改运行成功收尾时调用（``SqlGradingRepository.finalize``，Task 6c）：清零批改的连续失败计数——
    熔断数的是「**连续**失败」，没有这一步，隔很久的零星失败也会攒到阈值。暂停期间不动（计数留给教师看）。"""
    await reset_circuit_failure_streak(session, tenant_id, columns=GRADING_CIRCUIT, now=now)


async def resume_grading(session: AsyncSession, *, tenant_id: UUID) -> None:
    """批改台「恢复」：清 ``grading_paused``/``grading_pause_reason``/``grading_paused_at``/
    ``grading_failure_streak`` 四列。

    不重排任何运行——暂停期间它们一直停在 queued / retry_wait（没有 paused 态），恢复后下一跳分发就能领走；
    已经 failed 的运行留给教师逐份「重新自动给分」（R7）。签名里没有 ``now``：本函数不做任何时间判定，只在写
    ``updated_at`` 时需要一个时间戳，直接取全系统唯一时间源（同 08 ``park_paused_tenants`` 的例外）。
    """
    await clear_circuit_pause(session, tenant_id, columns=GRADING_CIRCUIT, now=current_time())


__all__ = [
    "GRADING_INTERRUPTED_MESSAGE",
    "GRADING_MAX_ATTEMPTS_EXCEEDED_MESSAGE",
    "ReapedGradingRun",
    "promote_due_grading_runs",
    "reap_grading_leases",
    "record_grading_failure",
    "reset_grading_failure_streak",
    "resume_grading",
    "select_dispatchable_grading_runs",
]
