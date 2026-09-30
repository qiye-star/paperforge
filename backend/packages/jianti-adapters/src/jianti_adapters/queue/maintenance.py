"""``document_jobs`` / ``extraction_runs`` 的维护与派发 SQL：过期租约回收、暂停租户

任务归位、到点重试提升、容量感知的派发候选查询。docs/rebuild/08 §2.3/§4.3，
stage 08 T11。与 ``lease.py`` 同一片并发核心的另一半——``lease.py`` 只做租约的
领取/断言/续租/释放，「这个任务该不该继续重试/该不该被派发」的判断都在这里。

## 时钟纪律

与 ``lease.py`` 一致：每一条 SQL 把 ``:now`` 当绑定参数传进来，绝不在 SQL 文本里写
``now()``/``CURRENT_TIMESTAMP``。``park_paused_tenants`` 是唯一的例外——它不做任何
基于时间的判定（不比较任何 ``*_at`` 列），只是在写 ``updated_at`` 时需要一个时间戳，
所以直接调用全系统唯一时间源 ``jianti_core.time.now()``，不需要调用方传参、也不需要
为一个「没有时间语义」的函数假装有一个可注入的时钟。

## 为什么四个批量修改函数都用 ``FOR UPDATE ... SKIP LOCKED``

``lease.py`` 的 ``assert_lease`` 用阻塞的 ``FOR UPDATE``——它要等同一行的健康写者
（心跳续租、正常业务写入）结束后重新判定，而不是把「有人正在写」误报成「租约丢了」。
这把行锁一直持有到调用方事务结束。本模块反过来：回收器/派发器必须**跳过**一个正在被
健康 worker 持有的行，而不是等它——`SKIP LOCKED` 让「这一行现在被别的事务锁着」直接
从候选集里消失，回收器与健康 worker 互不阻塞对方。四个批量函数（``reap_job_leases``、
``reap_run_leases``、``park_paused_tenants``、``promote_due_jobs``）都先用一个
``FOR UPDATE ... SKIP LOCKED`` 的 CTE 选出这一批要处理的主键，再用主键 JOIN 回去做
实际的 UPDATE——这样锁的粒度精确到「这一批候选行」，不会误锁到同一租户下其它不相关的行。

## ``select_dispatchable`` 必须保持零锁

这是本模块与另外四个函数**唯一**的架构差异：它只读、不加任何锁（没有 ``FOR UPDATE``，
没有 ``SKIP LOCKED``），完全依赖 MVCC 快照。真正的领取仍然是 ``lease.py::claim_job``
的职责（那里有咨询锁保证按租户串行化）——这里只是「看一眼现在能派给谁」，多个副本可以
对着同一个快照同时算出同一批候选，重复的候选在真正 ``claim_job`` 那一步会因为容量耗尽
或行已经不是 ``queued`` 而自然收敛成互不冲突的结果，不需要在查询这一层就上锁去避免。
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import Final
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.enums import DocumentJobStatus
from jianti_core.config import settings
from jianti_core.time import now
from jianti_domains.ingestion.retry import LEASE_INTERRUPTED_MESSAGE

#: 与 lib/extraction-queue.ts 的对应路径不同：那边是「写事务里真的失败了」才会走到这条
#: 消息；这里是「lease 已过期 + 已经没有重试机会」，所以措辞刻意区分「反复中断」而不是
#: 复述某一次具体的错误原因（回收器压根不知道 worker 当时在干什么）。
_MAX_ATTEMPTS_EXCEEDED_MESSAGE: Final = "工作进程反复中断，已达最大重试次数，任务失败"


@dataclass(frozen=True, slots=True)
class ReapedJob:
    """一条被回收租约的 ``document_jobs`` 行的处理结果，供调用方（T14 的

    ``dispatch_tick``）记日志/发指标用。``new_status`` 只会是 ``retry_wait`` 或
    ``failed`` 两者之一——回收器不会把任务判成别的状态。
    """

    document_id: UUID
    tenant_id: UUID
    new_status: DocumentJobStatus
    attempt: int


@dataclass(frozen=True, slots=True)
class DispatchCandidate:
    tenant_id: UUID
    document_id: UUID


# ── reap_job_leases ──────────────────────────────────────────────────

_REAP_JOB_LEASES_SQL = text(
    """
    WITH candidates AS (
        SELECT document_id
          FROM document_jobs
         WHERE status = 'processing'
           AND lease_expires_at <= :now
         ORDER BY lease_expires_at
         LIMIT :batch
           FOR UPDATE SKIP LOCKED
    )
    UPDATE document_jobs AS j
       SET status = CASE WHEN j.attempt >= :max_attempts THEN 'failed' ELSE 'retry_wait' END,
           next_attempt_at = CASE WHEN j.attempt >= :max_attempts THEN NULL ELSE :now END,
           lease_owner = NULL,
           lease_expires_at = NULL,
           last_error = CASE WHEN j.attempt >= :max_attempts
                             THEN :failed_message ELSE :interrupted_message END,
           stream_phase = CASE WHEN j.attempt >= :max_attempts THEN 'failed' ELSE 'retry_wait' END,
           updated_at = :now
      FROM candidates AS c
     WHERE j.document_id = c.document_id
    RETURNING j.document_id, j.tenant_id, j.attempt, j.status
    """
)


async def reap_job_leases(
    session: AsyncSession, *, now: datetime, max_attempts: int, batch: int = 500
) -> Sequence[ReapedJob]:
    """处理过期的 ``document_jobs.processing`` 租约。

    ``attempt >= max_attempts`` 的直接判 ``failed``；否则回 ``retry_wait``，
    ``next_attempt_at = now``——立即可再领，不额外退避。``attempt`` 已经在
    ``claim_job`` 领取时递增过一次，这里不再加一——回收只是承认「这次尝试没有
    结果」，不是开始一次新的尝试。
    """
    result = await session.execute(
        _REAP_JOB_LEASES_SQL,
        {
            "now": now,
            "max_attempts": max_attempts,
            "batch": batch,
            "interrupted_message": LEASE_INTERRUPTED_MESSAGE,
            "failed_message": _MAX_ATTEMPTS_EXCEEDED_MESSAGE,
        },
    )
    return [
        ReapedJob(
            document_id=row.document_id,
            tenant_id=row.tenant_id,
            new_status=DocumentJobStatus(row.status),
            attempt=row.attempt,
        )
        for row in result
    ]


# ── reap_run_leases ──────────────────────────────────────────────────

_REAP_RUN_LEASES_SQL = text(
    """
    WITH candidates AS (
        SELECT id
          FROM extraction_runs
         WHERE status = 'running'
           AND lease_expires_at <= :now
         ORDER BY lease_expires_at
         LIMIT :batch
           FOR UPDATE SKIP LOCKED
    )
    UPDATE extraction_runs AS r
       SET status = 'retry_wait',
           next_attempt_at = :now,
           lease_owner = NULL,
           lease_expires_at = NULL,
           error = COALESCE(r.error, :interrupted_message)
      FROM candidates AS c
     WHERE r.id = c.id
    RETURNING r.id
    """
)


async def reap_run_leases(session: AsyncSession, *, now: datetime, batch: int = 500) -> Sequence[UUID]:
    """处理过期的 ``extraction_runs.running`` 租约，回 ``retry_wait``。

    ``extraction_runs`` 没有 ``updated_at`` 列（有意如此，见 ``db/models/ingestion.py``
    的 ``ExtractionRun`` 类 docstring——状态变化即产生新行为，不需要单独的更新时间戳），
    这里不设置一个不存在的列。是否耗尽重试次数由 ``document_jobs`` 一侧的
    ``reap_job_leases``/``promote_due_jobs`` 判断，本函数不做那个判断。
    """
    result = await session.execute(
        _REAP_RUN_LEASES_SQL,
        {"now": now, "batch": batch, "interrupted_message": LEASE_INTERRUPTED_MESSAGE},
    )
    return [row.id for row in result]


# ── park_paused_tenants ──────────────────────────────────────────────

_PARK_PAUSED_JOBS_SQL = text(
    """
    WITH candidates AS (
        SELECT j.document_id
          FROM document_jobs AS j
          JOIN tenant_settings AS ts ON ts.tenant_id = j.tenant_id
         WHERE ts.extraction_paused
           AND j.status IN ('queued', 'retry_wait')
         ORDER BY j.queued_at
         LIMIT :batch
           FOR UPDATE OF j SKIP LOCKED
    )
    UPDATE document_jobs AS j
       SET status = 'paused',
           next_attempt_at = NULL,
           lease_owner = NULL,
           lease_expires_at = NULL,
           stream_phase = 'paused',
           updated_at = :now
      FROM candidates AS c
     WHERE j.document_id = c.document_id
    RETURNING j.document_id
    """
)


async def park_paused_tenants(session: AsyncSession, *, batch: int = 500) -> Sequence[UUID]:
    """把已暂停租户的 ``queued``/``retry_wait`` 任务归位为 ``paused``。

    绝不动 ``processing`` 状态的任务——暂停不能从活着的 worker 手里抢走租约；正在跑的
    任务自然跑完，只是它的后继任务（回收后重新排队、或还没被领取的其它任务）不再被派发。
    ``FOR UPDATE OF j``（只锁 ``document_jobs``，不锁 ``tenant_settings``）：这条语句
    要 JOIN ``tenant_settings`` 判断"这个租户是否暂停"，但不需要也不应该锁住
    ``tenant_settings`` 那一行——``circuit.py`` 的 ``record_extraction_failure``/
    ``pause_tenant`` 可能正持有那一行的 ``FOR UPDATE``，锁 ``tenant_settings`` 会跟它
    互相等待，锁 ``document_jobs`` 才是这条语句真正要保护的资源。
    """
    result = await session.execute(_PARK_PAUSED_JOBS_SQL, {"batch": batch, "now": now()})
    return [row.document_id for row in result]


# ── promote_due_jobs ─────────────────────────────────────────────────

_PROMOTE_DUE_JOBS_SQL = text(
    """
    WITH candidates AS (
        SELECT document_id
          FROM document_jobs
         WHERE status = 'retry_wait'
           AND next_attempt_at <= :now
         ORDER BY next_attempt_at
         LIMIT :batch
           FOR UPDATE SKIP LOCKED
    )
    UPDATE document_jobs AS j
       SET status = CASE WHEN j.attempt >= :max_attempts THEN 'failed' ELSE 'queued' END,
           next_attempt_at = NULL,
           last_error = CASE WHEN j.attempt >= :max_attempts THEN :failed_message ELSE j.last_error END,
           stream_phase = CASE WHEN j.attempt >= :max_attempts THEN 'failed' ELSE 'queued' END,
           updated_at = :now
      FROM candidates AS c
     WHERE j.document_id = c.document_id
    RETURNING j.document_id
    """
)


async def promote_due_jobs(
    session: AsyncSession, *, now: datetime, max_attempts: int, batch: int = 500
) -> Sequence[UUID]:
    """把到点（``next_attempt_at <= now``）的 ``retry_wait`` 任务提升为 ``queued``；

    ``attempt >= max_attempts`` 的到点任务直接改判为 ``failed``（这批任务已经在
    ``retry_wait`` 里等过退避了，到点时才第二次检查是否耗尽重试次数——
    ``reap_job_leases`` 在租约刚过期那一刻检查一次，本函数在退避到期、真要重新入队
    那一刻再检查一次，两处口径必须一致，都是 ``attempt >= max_attempts``）。
    ``next_attempt_at`` 无论判成哪个终态都清空——``queued`` 与 ``failed`` 都不需要它，
    只有 ``retry_wait`` 的 CHECK 约束要求非空。
    """
    result = await session.execute(
        _PROMOTE_DUE_JOBS_SQL,
        {
            "now": now,
            "max_attempts": max_attempts,
            "batch": batch,
            "failed_message": _MAX_ATTEMPTS_EXCEEDED_MESSAGE,
        },
    )
    return [row.document_id for row in result]


# ── select_dispatchable ──────────────────────────────────────────────

#: 容量的 1/100 下上界是结构性不变量（与迁移 0005 的
#: ``ck_tenant_settings_extraction_concurrency_range`` CHECK 逐字一致），不是运行时可调的
#: 配置项，所以直接写成字面量——与 ``jianti_domains.ingestion.retry`` 的
#: ``MIN_CONCURRENCY``/``MAX_CONCURRENCY`` 同一对数字，但这里没有从 Python 侧传参的必要
#: （SQL 里的 clamp 只需要边界值本身，不需要 retry.clamp_concurrency 那个函数体）。
_SELECT_DISPATCHABLE_SQL = text(
    """
    WITH queued_tenants AS (
        SELECT DISTINCT tenant_id
          FROM document_jobs
         WHERE status = 'queued'
    ),
    active_counts AS (
        SELECT tenant_id, count(*) AS active_count
          FROM document_jobs
         WHERE status = 'processing'
           AND lease_expires_at > :now
         GROUP BY tenant_id
    ),
    capacity AS (
        SELECT qt.tenant_id,
               GREATEST(
                 0,
                 GREATEST(1, LEAST(COALESCE(ts.extraction_concurrency, :default_concurrency), 100))
                 - COALESCE(ac.active_count, 0)
               ) AS headroom
          FROM queued_tenants AS qt
          JOIN tenants AS t ON t.id = qt.tenant_id
          LEFT JOIN tenant_settings AS ts ON ts.tenant_id = qt.tenant_id
          LEFT JOIN active_counts AS ac ON ac.tenant_id = qt.tenant_id
         WHERE NOT COALESCE(ts.extraction_paused, FALSE)
           AND t.status = 'active'
           AND t.deleted_at IS NULL
    ),
    ranked AS (
        SELECT j.tenant_id, j.document_id, j.priority, j.queued_at,
               row_number() OVER (
                 PARTITION BY j.tenant_id ORDER BY j.priority DESC, j.queued_at ASC
               ) AS rn
          FROM document_jobs AS j
          JOIN capacity AS c ON c.tenant_id = j.tenant_id
         WHERE j.status = 'queued' AND c.headroom > 0
    )
    SELECT r.tenant_id, r.document_id
      FROM ranked AS r
      JOIN capacity AS c ON c.tenant_id = r.tenant_id
     WHERE r.rn <= c.headroom
     ORDER BY r.priority DESC, r.queued_at ASC
     LIMIT :fanout
    """
)


async def select_dispatchable(
    session: AsyncSession, *, now: datetime, fanout: int = 64
) -> Sequence[DispatchCandidate]:
    """只读、零锁的派发候选查询——不修改任何行，不获取任何锁，可以被任意多个副本安全地

    并发调用（见模块顶部的架构说明）。

    每个租户：容量 = ``clamp(tenant_settings.extraction_concurrency ?? 默认值, 1, 100)``
    减去该租户当前 ``processing`` 且 ``lease_expires_at > now`` 的任务数（过期未回收的
    租约不占容量——与 ``lease.py::claim_job`` 的容量子查询口径逐字一致）；暂停的租户
    容量视为 0（``capacity`` CTE 的 ``WHERE NOT ... extraction_paused`` 直接让它们从候选
    集里消失，等价于容量 0）。停用 / 软删除的租户同样整个消失（终审 I3，阶段 14）：worker 入口的
    ``tenant_guard`` 不领租约直接返回、任务行留在 ``queued``，若仍被选中，它们按最老优先会一跳接一跳地
    占满 fanout 预算，饿死正常租户。在每个租户的容量内，按 ``priority DESC, queued_at ASC``
    取 ``queued`` 任务。

    ``fanout`` 限定的是**一次调度心跳总共发出多少个信号**，不是租户之间的公平性——
    终审复核 new minor C 纠正了这段 docstring 原来的说法（"避免一个大租户占满一次调度
    轮次，饿死其它租户"）。真实 SQL 里 ``ORDER BY r.priority DESC, r.queued_at ASC
    LIMIT :fanout`` 作用在窗口函数**之后**、跨全部租户的结果集上：per-tenant 的
    ``row_number()`` 只负责"每个租户最多取到自己的 headroom 条",之后那一刀是全局的，
    所以一个积压了大量高优先级任务的租户**确实可能**吃掉一整跳的 fanout 预算。

    这件事影响很小，所以这里选择改正说法而不是实现真正的按租户轮转：``dispatch_tick``
    是 1Hz 的，被挤掉的租户在下一跳（≤1 秒后）就有机会——大租户的积压每跳都在变薄，
    而且真正的准入闸门是 ``lease.claim_job`` 的租户级容量检查，不是这里。要做严格公平
    需要在 SQL 里按租户交错取数（例如按 ``rn`` 而不是 ``priority`` 排序再截断），那是
    一次真正的算法改动，不属于一轮有界的复核修复。
    """
    result = await session.execute(
        _SELECT_DISPATCHABLE_SQL,
        {"now": now, "default_concurrency": settings.extraction_default_concurrency, "fanout": fanout},
    )
    return [DispatchCandidate(tenant_id=row.tenant_id, document_id=row.document_id) for row in result]
