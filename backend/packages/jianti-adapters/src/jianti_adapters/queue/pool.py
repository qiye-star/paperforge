"""``TaskQueuePort``（``jianti_domains.ports``）的 arq 实现：``ArqTaskQueue``。

docs/rebuild/08，stage 08 T14。

**这个文件此前不存在**——分派给本任务的 brief 把它列在"Modify"清单里,但仓库里此前
没有任何一个任务（T1-T13）创建过 ``jianti_adapters/queue/pool.py``；分派记录的
Ruling 3 已经把它改判为"Create"。

## ``ArqTaskQueue`` 是谁在用、不是谁在用

它是 HTTP 路由（``POST /documents/{id}/queue``,尚未落地——见
``jianti_worker/CLAUDE.md``「调度形态」表的第一行）将来会用到的 ``TaskQueuePort``
实现：写一行 ``queued`` 的 ``document_jobs``、commit,然后调
``enqueue_extraction()`` 发**一次调度信号**,不领取任何租约——领取是
``jianti_worker.tasks.extraction.extract_document`` 自己在真正开工前几毫秒做的事。

worker 进程自己的调度环（``jianti_worker.tasks.dispatch.dispatch_tick``,1Hz cron）
**不经过这个类**：arq 已经把同一个连接池以 ``ctx["redis"]`` 的形式塞进了每个任务的
ctx 字典,`dispatch_tick` 不需要另外构造一个 ``ArqTaskQueue`` 实例。但两条路径**必须**
调同一个底层调用——不能一个走 ``ArqTaskQueue.enqueue_extraction()``、另一个自己拼一份
``enqueue_job()`` 参数（T17 fix round 1 就是这么留了个口子：round 1 只给
``enqueue_extraction()`` 加了 ``_expires`` 绑定,`dispatch_tick` 自己的原始调用被漏掉,
而后者恰恰是几乎每一次 retry 重新派发都会走的路径,不是只走一次的边角情形——round 2
finding 1 修的就是这个）。现在两条路径都调本模块的 ``enqueue_extraction_signal()``,
job id 模板、队列名、``_expires`` 绑定值只有这一处来源。

docs/plan/13 R5/R6：真正调 ``enqueue_job()`` 的只剩私有的 ``_enqueue_job()`` 一处；``enqueue_signal()`` 是它的
通用公开形状（返回 bool），``enqueue_extraction_signal()``（识题，仍返回 ``Job | None``）与
``enqueue_grading_signal()``（批改，``jianti:grade`` / ``grade:{run_id}``）是两个薄包装。

``QUEUE_NAME`` 定义在这里而不是 ``jianti_worker/settings.py``——两边都要用到同一个
队列名（settings.py 的 ``WorkerSettings.queue_name``、dispatch.py 里 `enqueue_job`
的 ``_queue_name``、这里的 ``enqueue_extraction``），放在 adapters 层这个单一来源,
worker 层直接 import,避免三份字面量各自维护、迟早漂移。
"""

from __future__ import annotations

import asyncio
from collections.abc import Sequence
from datetime import timedelta
from typing import Any, Final, Protocol
from uuid import UUID

from arq import create_pool
from arq.connections import ArqRedis, RedisSettings
from arq.jobs import Job

from jianti_core.config import settings
from jianti_domains.ports import TaskQueuePort

#: 见模块 docstring——`jianti_worker.settings.WorkerSettings.queue_name` 与
#: `jianti_worker.tasks.dispatch.dispatch_tick` 都从这里 import,不再另外声明。
QUEUE_NAME = "jianti:extract"

#: T17 fix round 1 finding 1——defense in depth 的第二层（第一层是
#: `clear_stale_dispatch_keys`，由 `reap_job_leases` 回收过期租约那一刻主动触发）。
#: 这一层保护的是第一层够不到的场景：worker 在 `claim_job` 之前、连
#: `document_jobs` 租约都还没拿到就被 SIGKILL——这种情况下没有任何租约会过期，
#: `reap_job_leases` 永远不会把这个 document_id 报给 `dispatch_tick`，第一层的
#: 清理调用永远不会发生。取 `extraction_lease_seconds` 的整数倍（而不是原样一份）：
#: 太短会让一个合法但暂时卡在排队/限流的信号被当成"过期"提前失效；4 倍
#: （默认配置下 360 秒）远小于 arq 默认的 24 小时,足够让这种"开工前就死"的孤儿
#: key 在几分钟内自愈,又给正常调度留了充分的缓冲。
#:
#: T17 fix round 2 finding 1——原来是模块私有的 ``_DISPATCH_SIGNAL_EXPIRES_SECONDS``,
#: 只供 `ArqTaskQueue.enqueue_extraction()` 一个调用点使用。但真正需要这个绑定值的
#: 不止那一个调用点——`dispatch_tick` 自己的原始 `enqueue_job()` 调用（每一次
#: retry 重新派发都会走）此前完全没有绑定,复现的是同一个 bug 的"24 小时孤儿键"
#: 症状,只是触发窗口从"分钟级"缩小到"毫秒级"（SIGKILL 恰好落在 arq 的
#: `start_jobs()` 标记开始与 `claim_job()` 真正提交之间）。改名去掉前导下划线、
#: 公开导出,让 `enqueue_extraction_signal()`（两条路径唯一共用的实际 `enqueue_job()`
#: 调用点，见下）作为这个值的唯一读者，从根上杜绝两条路径各自维护一份、迟早漂移的
#: 风险。
DISPATCH_SIGNAL_EXPIRES_SECONDS = settings.extraction_lease_seconds * 4


async def _enqueue_job(
    redis: ArqRedis,
    *,
    queue_name: str,
    function: str,
    job_id: str,
    args: Sequence[object],
    delay_seconds: float,
    expires_seconds: float,
) -> Job | None:
    """全模块唯一一处真正调 ``enqueue_job()`` 的地方——两条队列（识题 / 批改）、两条入队路径（HTTP 首次入队 /
    分发器每一跳的 redispatch）最终都落到这里，``_defer_by``/``_expires`` 的拼法只有一份（docs/plan/13 R5）。

    返回 arq 的 ``Job``（``None`` = 同 id 的信号已在队列里）。``enqueue_extraction_signal`` 保留这个返回类型——
    08 的调用方与测试读的是 ``Job | None``，改成 bool 会让「``is not None``」这类断言永远为真、悄悄失效。
    """
    return await redis.enqueue_job(
        function,
        *args,
        _job_id=job_id,
        _queue_name=queue_name,
        _defer_by=delay_seconds if delay_seconds > 0 else None,
        _expires=timedelta(seconds=expires_seconds),
    )


async def enqueue_signal(
    redis: ArqRedis,
    *,
    queue_name: str,
    function: str,
    job_id: str,
    args: Sequence[object],
    delay_seconds: float,
    expires_seconds: float,
) -> bool:
    """通用「排一次调度信号」（docs/plan/13 R5）：返回 False 只表示同 ``job_id`` 的信号已在队列里，不是失败——
    真正的派发由各自表上的租约状态机与周期性分发器兜底。

    ``args`` 是任务函数的位置参数（4.4 冻结签名里没写，但没有它任务函数拿不到运行 id——``job_id`` 只是去重键，
    arq 不会把它传给任务函数）。
    """
    job = await _enqueue_job(
        redis,
        queue_name=queue_name,
        function=function,
        job_id=job_id,
        args=args,
        delay_seconds=delay_seconds,
        expires_seconds=expires_seconds,
    )
    return job is not None


async def enqueue_extraction_signal(
    redis: ArqRedis, document_id: UUID, *, delay_seconds: float = 0.0
) -> Job | None:
    """实际执行一次「排队 ``extract_document``」的 ``enqueue_job()`` 调用。

    T17 fix round 2 finding 1——这是 job id 模板（``f"extract:{document_id}"``）、
    队列名（``QUEUE_NAME``）、``_expires`` 绑定值（``DISPATCH_SIGNAL_EXPIRES_SECONDS``）
    三者唯一的决定点。``ArqTaskQueue.enqueue_extraction()``（HTTP 路由第一次入队,见
    `jianti_api/routers/documents.py`）与 `jianti_worker.tasks.dispatch.dispatch_tick`
    （每一跳的 redispatch,不经过 ``ArqTaskQueue`` 实例,直接用 arq 塞进 ctx 的同一个
    连接池调用这个模块级函数）都必须调这一个函数,不允许任何一方自己另拼一份
    `enqueue_job` 参数——round 1 就是因为只改了前者,把后者（几乎每一次 retry 都会
    走的主路径）漏在外面,才有了 round 2 finding 1 这次修复。

    ``_job_id`` 是两条路径天然去重的关键：同一份文档任何时候最多只有一次调度信号
    排在队列里（arq 的 `enqueue_job` 在 ``arq:job:<id>``/``arq:result:<id>`` 任一
    存在时返回 ``None``,见 `jianti_worker/settings.py` 顶部关于 ``keep_result=0``
    的说明）。``delay_seconds`` 只有教师上传后第一次入队（`enqueue_extraction()`）
    可能需要非零值；`dispatch_tick` 的 redispatch 永远立即执行,调用方不传，
    走下面的默认值 0.0。
    """
    return await _enqueue_job(
        redis,
        queue_name=QUEUE_NAME,
        function="extract_document",
        job_id=f"extract:{document_id}",
        args=(str(document_id),),
        delay_seconds=delay_seconds,
        expires_seconds=DISPATCH_SIGNAL_EXPIRES_SECONDS,
    )


#: docs/plan/13 R6：批改队列（独立 worker 服务 ``grading-worker``、``GradingWorkerSettings.queue_name``）。
#: 一个 arq Worker 只消费一个队列，所以批改不能与识题共用 ``jianti:extract``。
GRADING_QUEUE_NAME: Final = "jianti:grade"

#: 与 ``DISPATCH_SIGNAL_EXPIRES_SECONDS`` 同一个理由、同一个倍数：worker 在 claim 之前就被
#: SIGKILL 时，没有租约可回收，孤儿 ``arq:job:grade:<id>`` 键只能靠这个 TTL 自愈——远小于 arq
#: 默认的 24 小时。
GRADING_SIGNAL_EXPIRES_SECONDS: Final = settings.grading_lease_seconds * 4


async def enqueue_grading_signal(redis: ArqRedis, run_id: UUID, *, delay_seconds: float = 0.0) -> bool:
    """排一次 ``grade_submission(ctx, run_id)``：队列 ``jianti:grade``、job id ``grade:{run_id}``（R6）。

    ``ArqTaskQueue.enqueue_grading``（提交 / 重新自动给分之后的首次入队）与
    ``grading_dispatch_tick``（每一跳的 redispatch，Task 6c）都必须调这一个函数——08 T17 round 2
    finding 1 的教训：两条路径各拼一份参数迟早漂移。
    """
    return await enqueue_signal(
        redis,
        queue_name=GRADING_QUEUE_NAME,
        function="grade_submission",
        job_id=f"grade:{run_id}",
        args=(str(run_id),),
        delay_seconds=delay_seconds,
        expires_seconds=GRADING_SIGNAL_EXPIRES_SECONDS,
    )


class ArqTaskQueue:
    """``TaskQueuePort`` 的 arq 实现。

    ``pool`` 由调用方构造/复用——进程内应当只有一份 ``ArqRedis`` 连接池,
    ``get_task_queue()`` 是取得它的推荐方式（惰性单例,首次调用才真正连接 Redis）。
    """

    def __init__(self, pool: ArqRedis) -> None:
        self._pool = pool

    async def enqueue_extraction(
        self, *, tenant_id: UUID, document_id: UUID, delay_seconds: float = 0.0
    ) -> bool:
        """入队一次识题任务信号——实际的 `enqueue_job()` 调用委托给模块级的

        `enqueue_extraction_signal()`（见其 docstring：两条入队路径共用的唯一
        实现,`_job_id`/``_queue_name``/``_expires`` 都只在那一处决定）。
        ``tenant_id`` 当前不需要传进去（`extract_document(ctx, document_id)` 自己
        会在真正领取租约时从 `document_jobs` 读出 tenant_id,见
        `jianti_worker/tasks/extraction.py`),只是 `TaskQueuePort` 协议本身要求这个
        参数（未来如果需要按租户做入队侧的限流/优先级标注,这里已经有现成的值可用）。
        """
        job = await enqueue_extraction_signal(self._pool, document_id, delay_seconds=delay_seconds)
        return job is not None

    async def enqueue_grading(self, *, tenant_id: UUID, run_id: UUID) -> bool:
        """入队一次批改信号——委托给 ``enqueue_grading_signal()``（同 ``enqueue_extraction`` 的分工）。

        ``tenant_id`` 同样只是协议要求的参数：``grade_submission`` 在领取租约时自己从
        ``grading_runs`` 读租户。连接池建池时的 ``default_queue_name`` 是识题队列，这里不依赖它——
        信号显式带 ``_queue_name``。
        """
        return await enqueue_grading_signal(self._pool, run_id)


#: arq 0.28.0 真实使用的三个 key 前缀——对着 ``.venv`` 里的 ``arq/constants.py`` 核实过
#: （``job_key_prefix``/``in_progress_key_prefix``/``result_key_prefix``），不是从文档抄
#: 的猜测。``ArqRedis.enqueue_job()``（``connections.py``）在前两者之一存在时无条件返回
#: ``None`` 拒绝入队；``Worker.finish_job()``/``finish_failed_job()``（``worker.py``）只在
#: 同一个进程内任务正常终结（成功或业务失败）时才会删掉这三个 key——SIGKILL 直接杀死
#: 进程，这次删除永远不会跑到，三个 key 就此孤儿化，见 `clear_stale_dispatch_keys`
#: docstring。
_ARQ_JOB_KEY_PREFIX = "arq:job:"
_ARQ_IN_PROGRESS_KEY_PREFIX = "arq:in-progress:"
_ARQ_RESULT_KEY_PREFIX = "arq:result:"


class _DeletableRedis(Protocol):
    """``clear_stale_dispatch_keys`` 实际用到的 Redis 命令子集——同

    ``jianti_adapters.queue.progress._RedisLike`` 同一个理由做成 Protocol，这样
    ``tests/unit`` 能注入一个不连真实 Redis 的最小假客户端,不需要因为类型检查而伪造
    一整个 ``ArqRedis`` 实例。

    返回类型故意标 ``Any`` 而不是 ``int``——真实的 ``redis.commands.core.CoreCommands.
    delete()`` 是一个**非** ``async def`` 的普通方法（``def delete(self, *names: KeyT)
    -> ResponseT``,``ResponseT = Union[Awaitable[Any], Any]``,兼容它在同步/流水线两种
    模式下的不同返回形态),对着 mypy 核实过——如果这里标成 ``async def ... -> int``,
    真实的 ``ArqRedis``/``redis.asyncio.Redis`` 反而会因为返回类型对不上而无法满足这个
    Protocol（``Any`` 与任何类型双向兼容,绕开了这个不匹配）。``clear_stale_dispatch_keys``
    内部仍然 ``await`` 这次调用——真实客户端的 ``ResponseT`` 在 asyncio 模式下确实是一个
    可 await 的对象,这里的类型只是刻意放宽到不会误伤真实实现。
    """

    def delete(self, *names: str) -> Any: ...


async def clear_stale_dispatch_keys(redis: _DeletableRedis, document_id: UUID) -> None:
    """清理一次僵死 worker 留下的 arq 任务标识键。

    docker kill（SIGKILL）会在 job 执行中途杀死进程，arq 自己的
    ``Worker.finish_job()``/``Worker.finish_failed_job()``（清理 ``arq:job:<id>``/
    ``arq:in-progress:<id>`` 两个键，见本模块 ``_ARQ_JOB_KEY_PREFIX`` 处的注释）只在
    启动这次任务的同一个进程里跑，SIGKILL 场景下永远不会执行——两个键就此孤儿化
    （``arq:job:*`` 默认 TTL 约 24 小时，``arq:in-progress:*`` 是
    ``job_timeout + 10s`` 约 3600 秒）。arq 的 ``enqueue_job()`` 只要看到
    ``arq:job:<id>`` 或 ``arq:result:<id>`` 存在就无条件拒绝入队——``document_jobs``
    表在 Postgres 层面已经被 `reap_job_leases` 正确回收成 ``queued``，但
    `jianti_worker.tasks.dispatch.dispatch_tick` 每一跳的 ``enqueue_job()`` 调用都会
    静默返回 ``None``，这份文档实际上被卡死到这两个键自然过期为止（最长将近 24
    小时），``document_jobs.status='queued'`` 看起来完全健康，实际上永远不会被重新
    执行。调用方（`dispatch_tick`）应该在 `reap_job_leases` 回收一个过期租约的同一
    时刻，把它对应的 arq 键也清掉，让下一跳 `dispatch_tick` 的 ``enqueue_job()``
    调用能真正把任务塞回去。

    ``redis.delete()`` 对不存在的 key 是安全的 no-op（返回 0，不抛异常），所以这里
    不需要先 ``exists()`` 判断——调用方甚至不需要知道这次调用是否真的清理到了什么。
    也顺手删一下 ``arq:result:<id>``：当前 `WorkerSettings` 全局 ``keep_result=0``
    意味着正常运行下这个键不会被写入，但删除一个从不存在的 key 同样是免费的 no-op，
    比起"因为理论上不会存在就不清"更保险——万一未来某个任务忘了带上
    ``keep_result=0``，这里的清理不会因此漏掉。
    """
    await _clear_stale_job_keys(redis, f"extract:{document_id}")


async def clear_stale_grading_keys(redis: _DeletableRedis, run_id: UUID) -> None:
    """``clear_stale_dispatch_keys`` 的批改版（docs/plan/13 Task 6c）：清 ``grade:{run_id}`` 的三个 arq 键。

    同一个病根：批改 worker 被 SIGKILL 时 arq 自己的收尾不跑，``arq:job:grade:<id>`` 孤儿化，
    ``grading_dispatch_tick`` 之后每一跳的 ``enqueue_grading_signal`` 都会被它静默挡住——``grading_runs``
    看起来是健康的 queued，实际要等 ``GRADING_SIGNAL_EXPIRES_SECONDS`` 过完才会被再次执行。调用方是
    ``grading_dispatch_tick``：``reap_grading_leases`` 回收到的**每一个**运行都清一次（不论回收成 retry_wait
    还是 failed——failed 的运行教师点「重新自动给分」后也要能立刻入队）。
    """
    await _clear_stale_job_keys(redis, f"grade:{run_id}")


async def _clear_stale_job_keys(redis: _DeletableRedis, job_id: str) -> None:
    await redis.delete(
        _ARQ_JOB_KEY_PREFIX + job_id,
        _ARQ_IN_PROGRESS_KEY_PREFIX + job_id,
        _ARQ_RESULT_KEY_PREFIX + job_id,
    )


_pool: ArqRedis | None = None
#: 守住"只建一次"这件事的锁——与 ``jianti_api.deps._progress_bus_lock`` 是同一个危害的
#: 同一套解法（一个需要 ``await`` 的惰性单例工厂），见 ``get_task_queue()``。
_pool_lock = asyncio.Lock()


async def get_task_queue() -> ArqTaskQueue:
    """惰性单例——首次调用才真正建立 Redis 连接池,之后复用同一个实例。

    与 ``jianti_adapters.models.factory.get_model_gateway()``/``jianti_adapters.
    storage.factory.get_storage()`` 同一个"惰性单例、生产环境只有一种实现"的形状,
    但不能用 ``@lru_cache`` 包一个同步函数——``create_pool()`` 本身是协程,第一次真正
    连接 Redis 需要 ``await``。

    终审复核 deferred minor 12：原来是裸的 ``if _pool is None: _pool = await ...``——
    ``await`` 是一个真实的让出点，两个并发的首次请求可以都在锁外看到 ``None``、都进去
    各建一份连接池，其中一份从此没有任何引用、也永远不会被关闭。``jianti_api.deps.
    progress_bus()`` 对着完全相同的危害已经写好了正确的双重检查锁定，这里逐字照搬它的
    形状：多数调用直接读全局变量（无锁、零开销），只有"确实还没建过"时才进锁，且进锁后
    重新检查一遍（防止两个并发调用都在锁外看到 ``None``、都排队等锁、第一个建好之后第二
    个不需要再建一次）。
    """
    global _pool
    if _pool is None:
        async with _pool_lock:
            if _pool is None:
                _pool = await create_pool(
                    RedisSettings.from_dsn(settings.redis_url), default_queue_name=QUEUE_NAME
                )
    return ArqTaskQueue(_pool)


def _conformance_check(pool: ArqRedis) -> TaskQueuePort:
    """纯类型层面的一致性检查（mypy 可验证,不在运行时被调用）：``ArqTaskQueue``

    必须原样满足 ``TaskQueuePort``——不在模块顶层构造一个哑实例去验证这件事
    （那样会在每次 import 这个模块时都创建一个没有任何用途的 ``ArqTaskQueue``),
    这个从未被调用的函数体本身就足够让 mypy 检查返回类型。
    """
    return ArqTaskQueue(pool)


__all__ = [
    "DISPATCH_SIGNAL_EXPIRES_SECONDS",
    "GRADING_QUEUE_NAME",
    "GRADING_SIGNAL_EXPIRES_SECONDS",
    "QUEUE_NAME",
    "ArqTaskQueue",
    "clear_stale_dispatch_keys",
    "clear_stale_grading_keys",
    "enqueue_extraction_signal",
    "enqueue_grading_signal",
    "enqueue_signal",
    "get_task_queue",
]
