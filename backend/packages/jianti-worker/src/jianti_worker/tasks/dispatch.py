"""``dispatch_tick``——arq cron,1Hz。docs/rebuild/08，stage 08 T14。

「调度形态：信号 / 准入 / 领取,三件事永不合并」表格里的中间一行：回收过期租约、
park 暂停租户、把到点的 ``retry_wait`` 提升为 ``queued``,在租户容量内**重新发信号**。
**绝不**在这里领取租约、绝不直接动正在跑的任务——那是 `jianti_worker.tasks.extraction.
extract_document` 自己的职责,见该模块顶部同一张分工表。

``select_dispatchable`` 是一个只读、零锁的容量快照（见
``jianti_adapters.queue.maintenance`` 模块 docstring),不代表"这个 worker 进程现在
真的有空闲槽位"——真正的准入判断（进程内并发计数器）与租约领取必须挨在一起、在
`extract_document` 真正开工前几毫秒才做,这里只是"看一眼现在能派给谁"再喊一嗓子。

## 为什么要一把跨副本去重锁

`cron(..., unique=True)` 已经让同一个"下一跳时刻"在多副本部署里只被一个 worker
实际执行一次,但如果 Redis 或数据库短暂抖动导致某一跳的处理时间超过 1 秒,下一次 cron
触发时上一跳可能还没跑完——``SET jianti:dispatch:lock <worker_id> NX PX 900`` 防止
这种积压后的重叠调度互相踩踏（900ms < 1000ms 的 tick 间隔,保证锁不会一直续到下一跳
还没释放又抢不到,变成整条 dispatch 管线卡死）。拿不到锁直接返回,不重试、不等待——
下一跳（≤1 秒后）自然会再试一次。
"""

from __future__ import annotations

import logging
from typing import Any

from jianti_adapters.db.session import session_scope
from jianti_adapters.queue.maintenance import (
    park_paused_tenants,
    promote_due_jobs,
    reap_job_leases,
    reap_run_leases,
    select_dispatchable,
)
from jianti_adapters.queue.pool import clear_stale_dispatch_keys, enqueue_extraction_signal
from jianti_core.config import settings
from jianti_core.time import now

logger = logging.getLogger("jianti.worker")

_DISPATCH_LOCK_KEY = "jianti:dispatch:lock"
_DISPATCH_LOCK_TTL_MS = 900


async def dispatch_tick(ctx: dict[str, Any]) -> None:
    if ctx.get("shutting_down"):
        return

    redis = ctx["redis"]  # arq 自带的 ArqRedis 连接池，见 jianti_worker/settings.py 的说明
    worker_id: str = ctx["worker_id"]
    got_lock = await redis.set(_DISPATCH_LOCK_KEY, worker_id, nx=True, px=_DISPATCH_LOCK_TTL_MS)
    if not got_lock:
        return

    moment = now()
    max_attempts = settings.extraction_max_attempts

    # 五个独立的短事务，各自 session_scope()——不是一个跨越全部五步的大事务：这些函数
    # 各自内部已经用 `FOR UPDATE ... SKIP LOCKED`/零锁读做了正确的并发控制（见
    # jianti_adapters.queue.maintenance 模块 docstring),没有理由把它们的锁持有时间
    # 拼接在一起，白白拉长这一跳占用连接的时间。
    async with session_scope() as session:
        reaped_jobs = await reap_job_leases(session, now=moment, max_attempts=max_attempts)

    # T17 fix round 1 finding 1——docker kill（SIGKILL）杀死 worker 进程时，arq 自己的
    # Worker.finish_job()/finish_failed_job()（清理 arq:job:<id>/arq:in-progress:<id>
    # 两个键）只在启动这次任务的同一个进程里跑，永远不会执行，两个键就此孤儿化
    # （见 jianti_adapters.queue.pool.clear_stale_dispatch_keys 模块级注释与函数
    # docstring）。上面 reap_job_leases 已经把这些文档在 Postgres 层面正确回收成
    # queued/retry_wait/failed，但如果不在这里把对应的 arq 键也清掉，本函数末尾的
    # enqueue_job() 会被这些孤儿键无条件拒绝——document_jobs.status 看起来完全健康，
    # 实际上要等键自然过期（arq:job:* 默认约 24 小时）才会被重新调度。必须遍历
    # reap_job_leases 这一次真正回收到的每一个 document_id（不是上一跳的缓存,也不是
    # 只处理第一个）——独立的 Redis key，删除顺序/是否并发无关紧要。
    #
    # reap_run_leases 不需要同样处理：它只改 extraction_runs 的行（running→
    # retry_wait),从不触碰 document_jobs.status——一份文档只有在自己的
    # document_jobs 租约（reap_job_leases 回收的那一个)过期时才会变回
    # queued/retry_wait 从而重新变得可派发；run 级租约独立过期时,document_jobs 仍是
    # processing（心跳还在续或者也一并僵死,后者会在同一批/下一跳被 reap_job_leases
    # 抓到),不会绕开 document_jobs 的状态机直接触发重新派发,所以这里没有对称处理的
    # 必要（对着 jianti_adapters.queue.maintenance.reap_run_leases 与
    # jianti_adapters.ingestion.repository 里 extraction_runs 租约字段的写入路径核实
    # 过，不是猜测）。
    for reaped in reaped_jobs:
        await clear_stale_dispatch_keys(redis, reaped.document_id)

    async with session_scope() as session:
        reaped_runs = await reap_run_leases(session, now=moment)
    async with session_scope() as session:
        await park_paused_tenants(session)
    async with session_scope() as session:
        promoted = await promote_due_jobs(session, now=moment, max_attempts=max_attempts)
    async with session_scope() as session:
        candidates = await select_dispatchable(
            session, now=moment, fanout=settings.extraction_dispatch_fanout
        )

    if reaped_jobs or reaped_runs or promoted:
        logger.info(
            "dispatch_tick 回收/提升：reaped_jobs=%d reaped_runs=%d promoted=%d",
            len(reaped_jobs),
            len(reaped_runs),
            len(promoted),
        )

    for candidate in candidates:
        # 返回 None 就是"已经在队列里/结果还没过期"（arq 靠 _job_id 天然去重),是正常
        # 现象,不代表这一跳出了什么问题,不需要特殊处理——下一跳会用一份新的容量快照
        # 重新算一遍，不会因为这次的 None 而漏派发。
        #
        # T17 fix round 2 finding 1——这里此前是一次原始的 `redis.enqueue_job()` 调用，
        # 没有带 `_expires`，用的是 arq 默认的约 24 小时。而这一行恰恰是几乎每一次
        # retry（queued/retry_wait → redispatch）都会走的主路径，不是只走一次的
        # `ArqTaskQueue.enqueue_extraction()`（HTTP 路由首次入队）能覆盖到的边角情形：
        # 如果 SIGKILL 恰好落在 arq `start_jobs()` 标记开始与 `claim_job()` 真正提交
        # 之间的极窄窗口，`document_jobs.status` 永远不会到达 'processing'，会一直停
        # 在 'queued'——`reap_job_leases` 的 SQL 只处理 `status = 'processing'` 的行，
        # 这一行永远不会被它选中，`clear_stale_dispatch_keys` 也就永远不会被触发。
        # `select_dispatchable` 会一跳接一跳地重新选中同一个 'queued' 文档，而这里的
        # `enqueue_job()` 会对着同一个孤儿键静默失败长达 24 小时——复现的正是原始
        # bug 的症状，只是触发窗口从"分钟级"缩小到"毫秒级"。改调
        # `enqueue_extraction_signal()`（`jianti_adapters.queue.pool`）复用与
        # `ArqTaskQueue.enqueue_extraction()` 完全相同的 `_expires` 绑定
        # （`DISPATCH_SIGNAL_EXPIRES_SECONDS`），不在这里另外发明第二个数字。
        await enqueue_extraction_signal(redis, candidate.document_id)


__all__ = ["dispatch_tick"]
