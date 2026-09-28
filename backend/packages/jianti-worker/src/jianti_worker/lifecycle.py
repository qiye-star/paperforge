"""worker 进程生命周期钩子：``on_startup`` / ``on_job_start`` / ``on_job_end`` /

``on_shutdown``。docs/rebuild/08，stage 08 T14。

``ctx["active"]`` 是本文件与 ``jianti_worker.tasks.extraction`` 共享的唯一可变状态：
一个 worker 实例当前正持有哪些文档的识题租约,供 ``on_shutdown`` 在 SIGTERM 时逐个
主动释放（这是"优雅退出"相对"任由租约自然过期"应该带来的好处——否则重启后任务要
卡满 90 秒才被别的 worker 接管,见 ``jianti_worker/CLAUDE.md``「优雅退出」一节）。

## ``ctx["active"]`` 的所有权规则（这条注释请勿删除）

``extract_document`` 只在**干净终态**（complete/retry_wait/failed——三者都已经通过
``reconcile_document()`` → ``repo.finalize()`` 清空了 ``document_jobs`` 的
``lease_owner``/``lease_expires_at``)时自己 ``ctx["active"].pop(document_id, None)``。
遇到 ``asyncio.CancelledError``（SIGTERM 之后 arq 的 ``job_completion_wait`` 倒计时
耗尽,仍在跑的任务被取消）时**必须保留**这个条目、原样重新抛出——``on_shutdown`` 才是
这种情形下唯一负责释放租约的一方。``lease.release_lease()`` 的
``WHERE status='processing' AND lease_owner=:me`` 让"同一把租约被释放两次"退化成
第二次 0 行的 no-op,所以这两条路径（``extract_document`` 自己 pop、``on_shutdown``
兜底释放）即使偶然都跑到,也不会互相打架或重复计数。

## docs/plan/13 R5——``ActiveLease.release`` 回调

批改 worker（``grading-worker``，Task 6c）复用这套钩子，但它持有的是 ``grading_runs`` 的租约。
条目因此可以带一个 ``release(session, now)`` 回调（通常包着
``grading_lease.release_grading_lease``），``on_shutdown`` 有回调就调回调，没有就照 08 用
``document_id`` 调 ``lease.release_lease``。同样的所有权规则适用于批改任务：只有
``asyncio.CancelledError`` 时保留条目交给 ``on_shutdown``，其余退出路径自己 pop。回调返回
是否真的释放了一行（``release_grading_lease`` 的返回值），「已释放 N 个」按实际释放数计。
"""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime
from typing import Any
from uuid import UUID

from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.engine import get_engine
from jianti_adapters.db.session import session_scope
from jianti_adapters.queue.lease import release_lease
from jianti_adapters.queue.progress import ProgressBus
from jianti_core.config import settings
from jianti_core.ids import new_ulid
from jianti_core.logging import configure_logging, request_id_var, tenant_id_var
from jianti_core.time import now

logger = logging.getLogger("jianti.worker")


#: ``release(session, now) -> 是否真的释放了一行``：优雅退出时把这把租约还给队列。必须对重复调用
#: 无害（第二次返回 False）。
ReleaseCallback = Callable[[AsyncSession, datetime], Awaitable[bool]]


@dataclass(slots=True)
class ActiveLease:
    """一把当前由本 worker 实例持有的租约——``ctx["active"]`` 的 value 形状。

    识题（08）：``ActiveLease(document_id=..., tenant_id=...)``，``on_shutdown`` 用
    ``document_id`` 调 ``release_lease``。批改（13）：``ActiveLease(release=..., tenant_id=...)``，
    ``on_shutdown`` 调 ``release``。两者至少给一个，否则 ``on_shutdown`` 无从释放——构造时就
    ``TypeError``。
    """

    document_id: UUID | None = None
    tenant_id: UUID | None = None
    release: ReleaseCallback | None = None

    def __post_init__(self) -> None:
        if self.release is None and self.document_id is None:
            raise TypeError("ActiveLease 需要 release 回调或 document_id 之一")


async def on_startup(ctx: dict[str, Any]) -> None:
    """装配一次性的进程级状态：worker 自己的身份、本地并发记账、Redis 进度总线、

    提前建好的数据库连接池。``ctx["worker_id"]`` 是 ``document_jobs.lease_owner`` 落库
    的那个字符串,``new_ulid()`` 保证同一秒起的多个 worker 副本也不会撞号。
    """
    configure_logging(settings.log_level)
    ctx["worker_id"] = f"w-{new_ulid()}"
    ctx["active"] = {}
    ctx["running"] = 0
    ctx["shutting_down"] = False
    ctx["progress"] = await ProgressBus.create()
    get_engine()  # 提前建池——第一个真正的任务不需要现付连接建立的延迟
    logger.info("worker 启动：worker_id=%s", ctx["worker_id"])


async def on_job_start(ctx: dict[str, Any]) -> None:
    """每个 arq 任务（``extract_document`` 与 ``dispatch_tick`` 都会触发)开始前重置一次

    ``jianti_core.logging`` 的两个 ContextVar——同一个 worker 进程在多个并发任务之间
    复用,不重置的话上一个任务留下的 tenant_id 有可能出现在下一个任务的日志行里（虽然
    asyncio.Task 各自持有独立的 context 快照,理论上不会真正串号,但显式清零一次比依赖
    这条隐含保证更省心,也是 brief 明确要求的行为）。``request_id_var`` 用一个新的 ULID
    填,方便同一次任务的多条日志能靠这个值串起来。
    """
    request_id_var.set(new_ulid())
    tenant_id_var.set("")


async def on_job_end(ctx: dict[str, Any]) -> None:
    """任务结束后把两个 ContextVar 清空。

    **不**在这里做 ``ctx["running"] -= 1``——`extract_document` 自己的
    ``try/finally`` 已经包住了整个函数体做这件事（见 `jianti_worker/tasks/
    extraction.py`),这里是 arq 的全局钩子,对**每一个**任务（包括从不递增
    ``ctx["running"]`` 的 `dispatch_tick` cron)都会触发一次——如果在这里也做一次
    无条件的 ``-= 1``,`dispatch_tick` 每跳一次都会把这个计数器拉低一次,准入检查
    (`ctx["running"] >= extraction_worker_max_jobs`)会在没有任何 `extract_document`
    真正在跑的情况下也被永久性地放宽,直到计数器跌成负数——这正是"两处地方各记一次
    账"的经典重复计数错误,所以这里刻意什么都不做。
    """
    request_id_var.set("")
    tenant_id_var.set("")


async def on_shutdown(ctx: dict[str, Any]) -> None:
    """SIGTERM 触发。标记 ``shutting_down``（`extract_document` 的非阻塞准入检查会看到

    这个标志立刻拒绝新任务,不再领取新的租约）,然后遍历 ``ctx["active"]`` 主动释放
    每一把仍然持有的租约——见模块 docstring「所有权规则」。单个租约释放失败要 catch 住
    继续下一个,不能让一次失败连累其余租约的释放。最后这一行 INFO 日志是验收清单
    第 8 条直接要看的,不要改措辞。
    """
    ctx["shutting_down"] = True
    active: dict[UUID, ActiveLease] = ctx.get("active", {})
    worker_id: str = ctx["worker_id"]

    released = 0
    for key, lease_info in list(active.items()):
        try:
            async with session_scope() as session:
                if lease_info.release is not None:
                    rowcount = 1 if await lease_info.release(session, now()) else 0
                elif lease_info.document_id is not None:
                    rowcount = await release_lease(session, lease_info.document_id, worker_id, now=now())
                else:  # pragma: no cover - __post_init__ 已经挡住
                    rowcount = 0
            if rowcount:
                released += 1
        except Exception:
            logger.exception("释放租约失败，跳过继续下一个：lease=%s", key)

    logger.info("worker 已释放 %d 个租约", released)

    progress: ProgressBus | None = ctx.get("progress")
    if progress is not None:
        await progress.aclose()
    await get_engine().dispose()


__all__ = ["ActiveLease", "ReleaseCallback", "on_job_end", "on_job_start", "on_shutdown", "on_startup"]
