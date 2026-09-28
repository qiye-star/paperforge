"""``grading_dispatch_tick``——批改 worker 的 arq cron，1Hz。docs/plan/13 R6/R20，Task 6c。

照 08 的 ``tasks/dispatch.py``（分工与去重锁的理由见那里）：回收过期租约 → 到点的 ``retry_wait`` 提升为
``queued`` → 在租户批改容量内重新发信号。**绝不**领取租约——那是 ``grade_submission`` 自己的事。

cron 名必须与识题的 ``dispatch_tick`` 不同：arq 的 cron 唯一 id 是 ``"{name}:{ms}"``，同名的两个 cron
（哪怕在不同的 worker 进程、不同的队列里）会互相把对方的这一跳当成「已经有人跑了」。去重锁同理另起一把
``jianti:grade-dispatch:lock``。

## 回收之后的两件事（Task 6a 交接）

``reap_grading_leases`` 返回这一跳回收到的每一条运行：

1. **每一条**都清 ``grade:{run_id}`` 的残留 arq 键（``pool.clear_stale_grading_keys``）——worker 被 SIGKILL 时
   arq 自己的收尾不跑，不清的话之后每一跳的 ``enqueue_grading_signal`` 都会被孤儿键静默挡住。
2. ``status == FAILED`` 的，在**回收的同一个事务里**调 ``recompute_submission``：
   回收 SQL 只把提交转 ai_graded，
   不重算总分与复核态（R20）。回收锁的是运行（``SKIP LOCKED``）再是提交，重算只再碰这份已锁住的提交，
   加锁顺序「运行 → 提交」不变。

``max_attempts`` 一律 ``GRADING_MAX_ATTEMPTS``（5），不用识题的 ``extraction_max_attempts``（8）。
"""

from __future__ import annotations

import logging
from typing import Any, Final

from jianti_adapters.db.session import session_scope
from jianti_adapters.queue.grading_maintenance import (
    promote_due_grading_runs,
    reap_grading_leases,
    select_dispatchable_grading_runs,
)
from jianti_adapters.queue.pool import clear_stale_grading_keys, enqueue_grading_signal
from jianti_adapters.teaching.submission_service import recompute_submission
from jianti_core.time import now
from jianti_domains.enums import ExtractionRunStatus
from jianti_domains.teaching.grading import GRADING_MAX_ATTEMPTS

logger = logging.getLogger("jianti.worker")

GRADING_DISPATCH_LOCK_KEY: Final = "jianti:grade-dispatch:lock"
#: 同 08：< 1000ms 的 tick 间隔，锁不会一直续到下一跳。
_DISPATCH_LOCK_TTL_MS: Final = 900
#: 一跳最多发多少个信号。信号按 ``grade:{run_id}`` 去重、真正的准入是 ``claim_grading_run``，
#: 这个数只防一次积压把 Redis 刷爆；被截断的下一跳（≤1 秒）就有机会。
GRADING_DISPATCH_LIMIT: Final = 200


async def grading_dispatch_tick(ctx: dict[str, Any]) -> None:
    if ctx.get("shutting_down"):
        return
    redis = ctx["redis"]
    worker_id: str = ctx["worker_id"]
    if not await redis.set(GRADING_DISPATCH_LOCK_KEY, worker_id, nx=True, px=_DISPATCH_LOCK_TTL_MS):
        return

    moment = now()
    async with session_scope() as session:
        reaped = await reap_grading_leases(session, now=moment, max_attempts=GRADING_MAX_ATTEMPTS)
        for run in reaped:
            if run.status is ExtractionRunStatus.FAILED:
                await recompute_submission(session, submission_id=run.submission_id, now=moment)
    for run in reaped:
        await clear_stale_grading_keys(redis, run.run_id)

    async with session_scope() as session:
        promoted = await promote_due_grading_runs(session, now=moment)
    async with session_scope() as session:
        candidates = await select_dispatchable_grading_runs(session, now=moment, limit=GRADING_DISPATCH_LIMIT)

    if reaped or promoted:
        logger.info(
            "grading_dispatch_tick 回收/提升：reaped=%d failed=%d promoted=%d",
            len(reaped),
            sum(1 for run in reaped if run.status is ExtractionRunStatus.FAILED),
            promoted,
        )
    for _tenant_id, run_id in candidates:
        # False = 同 id 的信号已在队列里（arq 按 job id 去重），正常现象。
        await enqueue_grading_signal(redis, run_id)


__all__ = ["GRADING_DISPATCH_LIMIT", "GRADING_DISPATCH_LOCK_KEY", "grading_dispatch_tick"]
