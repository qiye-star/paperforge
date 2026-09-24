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
ctx 字典,`dispatch_tick` 直接用它调 `enqueue_job`,不需要另外构造一个
``ArqTaskQueue`` 实例——两条路径最终都是同一个 Redis 连接池上的同一条
``ArqRedis.enqueue_job()`` 调用,只是入口不同（一个是 HTTP 路由的应用服务层,一个是
worker 自己的调度 cron）。

``QUEUE_NAME`` 定义在这里而不是 ``jianti_worker/settings.py``——两边都要用到同一个
队列名（settings.py 的 ``WorkerSettings.queue_name``、dispatch.py 里 `enqueue_job`
的 ``_queue_name``、这里的 ``enqueue_extraction``），放在 adapters 层这个单一来源,
worker 层直接 import,避免三份字面量各自维护、迟早漂移。
"""

from __future__ import annotations

from datetime import timedelta
from typing import Any, Protocol
from uuid import UUID

from arq import create_pool
from arq.connections import ArqRedis, RedisSettings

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
_DISPATCH_SIGNAL_EXPIRES_SECONDS = settings.extraction_lease_seconds * 4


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
        """入队一次识题任务信号。``_job_id`` 与 ``_queue_name`` 固定为

        ``f"extract:{document_id}"``/``QUEUE_NAME``——与 `dispatch_tick` 重新发信号
        时用的完全同一个 job id 模板,两者天然去重（arq 的 `enqueue_job` 在
        ``arq:job:<id>``/``arq:result:<id>`` 任一存在时返回 ``None``,见
        `jianti_worker/settings.py` 顶部关于 ``keep_result=0`` 的说明——同一份文档
        永远最多只有一次调度信号排在队列里）。``tenant_id`` 当前不需要传进
        `enqueue_job`（`extract_document(ctx, document_id)` 自己会在真正领取租约时
        从 `document_jobs` 读出 tenant_id,见 `jianti_worker/tasks/extraction.py`),
        只是 `TaskQueuePort` 协议本身要求这个参数（未来如果需要按租户做入队侧的
        限流/优先级标注,这里已经有现成的值可用）。

        ``_expires``：T17 fix round 1 finding 1——不依赖 arq 默认的 24 小时,见
        `_DISPATCH_SIGNAL_EXPIRES_SECONDS` 处的注释。
        """
        job = await self._pool.enqueue_job(
            "extract_document",
            str(document_id),
            _job_id=f"extract:{document_id}",
            _queue_name=QUEUE_NAME,
            _defer_by=delay_seconds if delay_seconds > 0 else None,
            _expires=timedelta(seconds=_DISPATCH_SIGNAL_EXPIRES_SECONDS),
        )
        return job is not None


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
    job_id = f"extract:{document_id}"
    await redis.delete(
        _ARQ_JOB_KEY_PREFIX + job_id,
        _ARQ_IN_PROGRESS_KEY_PREFIX + job_id,
        _ARQ_RESULT_KEY_PREFIX + job_id,
    )


_pool: ArqRedis | None = None


async def get_task_queue() -> ArqTaskQueue:
    """惰性单例——首次调用才真正建立 Redis 连接池,之后复用同一个实例。

    与 ``jianti_adapters.models.factory.get_model_gateway()``/``jianti_adapters.
    storage.factory.get_storage()`` 同一个"惰性单例、生产环境只有一种实现"的形状,
    但不能用 ``@lru_cache`` 包一个同步函数——``create_pool()`` 本身是协程,第一次真正
    连接 Redis 需要 ``await``。
    """
    global _pool
    if _pool is None:
        _pool = await create_pool(RedisSettings.from_dsn(settings.redis_url), default_queue_name=QUEUE_NAME)
    return ArqTaskQueue(_pool)


def _conformance_check(pool: ArqRedis) -> TaskQueuePort:
    """纯类型层面的一致性检查（mypy 可验证,不在运行时被调用）：``ArqTaskQueue``

    必须原样满足 ``TaskQueuePort``——不在模块顶层构造一个哑实例去验证这件事
    （那样会在每次 import 这个模块时都创建一个没有任何用途的 ``ArqTaskQueue``),
    这个从未被调用的函数体本身就足够让 mypy 检查返回类型。
    """
    return ArqTaskQueue(pool)


__all__ = ["QUEUE_NAME", "ArqTaskQueue", "clear_stale_dispatch_keys", "get_task_queue"]
