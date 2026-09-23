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

from uuid import UUID

from arq import create_pool
from arq.connections import ArqRedis, RedisSettings

from jianti_core.config import settings
from jianti_domains.ports import TaskQueuePort

#: 见模块 docstring——`jianti_worker.settings.WorkerSettings.queue_name` 与
#: `jianti_worker.tasks.dispatch.dispatch_tick` 都从这里 import,不再另外声明。
QUEUE_NAME = "jianti:extract"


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
        """
        job = await self._pool.enqueue_job(
            "extract_document",
            str(document_id),
            _job_id=f"extract:{document_id}",
            _queue_name=QUEUE_NAME,
            _defer_by=delay_seconds if delay_seconds > 0 else None,
        )
        return job is not None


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


__all__ = ["QUEUE_NAME", "ArqTaskQueue", "get_task_queue"]
