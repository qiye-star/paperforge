"""arq ``WorkerSettings``——把 Task 1-13 的全部组件装配成一个可以

``uv run arq jianti_worker.settings.WorkerSettings`` 启动的后台进程。docs/rebuild/08，
stage 08 T14（这是整个计划里集成度最高的一个任务：本文件本身只是把
`jianti_worker.lifecycle`/`jianti_worker.tasks.dispatch`/`jianti_worker.tasks.extraction`
三个模块的产出接进 arq 认识的形状,真正的行为都在那三个模块里）。

## arq 0.28.0 的三个坑（已经对着 ``.venv`` 里的真实源码核实过,不是通用文档的描述）

1. ``enqueue_job`` 在 ``arq:job:<id>`` **或** ``arq:result:<id>`` 任一存在时返回
   ``None``（``connections.py`` 的 ``enqueue_job``——两个 key 只要有一个还在就拒绝
   入队),而 ``finish_job`` 只在 ``keep_result_s > 0`` 时才会写结果键。**因此
   ``keep_result=0`` 必须写到 `functions`/`cron_jobs` 里的每一条,以及类级别的默认值
   ——否则一份文档完成之后,它的结果键会在过期之前（arq 默认 1 小时）挡住同一个
   ``_job_id`` 的下一次入队。**
2. ``Worker.heart_beat()`` 内部按 ``max(poll_delay_s, 0.5)`` 算 cron 的检查窗口
   （``run_cron(now, max(poll_delay_s, 0.5), num_windows=2)``）,所以 **``poll_delay``
   必须 ≤ 0.5**,否则 `dispatch_tick` 这种 1 秒一跳的 cron 会漏拍/抖动。
3. ``get_kwargs()`` 直接读 ``WorkerSettings.__dict__``（``worker.py``）——模块级函数
   原样赋进类体、取出来还是普通函数,**不需要、也不应该用 ``staticmethod`` 包一层**。

另：``job_completion_wait`` 是这个 arq 版本里"SIGTERM 后立即停止领新任务、给在跑的
任务最多 N 秒收尾、超时才取消"的真实属性名（对着 ``worker.py::Worker.__init__`` 核实
过,与 brief 给出的名字一致,不需要改名）。

## 为什么 ``max_tries=1`` + ``retry_jobs=False`` 到处都要写

重试语义完全归 `document_jobs`/`extraction_runs` 自己的状态机（`jianti_domains.
ingestion.retry` 的退避表、`jianti_adapters.queue.maintenance` 的回收/提升）——如果
arq 自己的重试机制也打开,两套重试引擎各自计数,会出现"第 14 次尝试 / 共 8 次"这种
两边账对不上的情况。`document_jobs.attempt` 才是唯一权威的尝试计数。

## 为什么 ``cron`` 用 ``unique=True``

`cron(..., unique=True)` 把 job id 定成 ``f"{name}:{next_run_ms}"``——同一个"下一跳
时刻"在多副本部署里天然只会被一个 worker 实际执行一次,不需要任何额外的分布式锁就能
避免多副本重复跑 `dispatch_tick`（`dispatch_tick` 内部另有一把 `SET NX PX` 锁,防的是
"积压后同一跳被同一个 worker 自己的下一次 poll 又摸到"这个不同的场景,两把锁不冗余,
见 `jianti_worker/tasks/dispatch.py` 模块 docstring）。
"""

from __future__ import annotations

from arq import cron, func
from arq.connections import RedisSettings

from jianti_adapters.queue.pool import QUEUE_NAME
from jianti_core.config import settings as app_settings
from jianti_worker.lifecycle import on_job_end, on_job_start, on_shutdown, on_startup
from jianti_worker.tasks.dispatch import dispatch_tick
from jianti_worker.tasks.extraction import extract_document

#: `second=` 传给 `cron()` 的 `OptionType`（`arq.typing.OptionType = Union[None,
#: set[int], int]`——对着 `.venv` 源码核实过，是可变的 `set`，不是 `frozenset`，
#: 传 `frozenset` 会被 mypy 拒绝）接受一个合法取值集合——传全部 60 个秒数即为
#: "每秒都跑一次"（`docs/rebuild/08` §2 的 1Hz 调度环）。
EVERY_SECOND: set[int] = set(range(60))


class WorkerSettings:
    """``uv run arq jianti_worker.settings.WorkerSettings`` 的入口类。

    `arq.worker.get_kwargs()` 直接读这个类的 `__dict__`,过滤出 `Worker.__init__` 认识
    的参数名——类体里每一个属性名都必须原样匹配 `Worker.__init__` 的形参名（`queue_name`/
    `functions`/`cron_jobs`/`redis_settings`/`on_startup`/... ），多余的属性名会被
    `get_kwargs()` 静默忽略,不会报错,所以命名对齐全靠人工核对（本文件写好之后对着
    `Worker.__init__` 的签名逐个核对过一遍）。
    """

    redis_settings = RedisSettings.from_dsn(app_settings.redis_url)
    queue_name = QUEUE_NAME

    # 元组不是列表——arq 只要求 Sequence，用不可变的元组换掉 ruff RUF012（可变的类属性
    # 默认值）这条警告，没有任何行为差异。
    functions = (func(extract_document, name="extract_document", keep_result=0, max_tries=1, timeout=3600),)
    cron_jobs = (
        cron(
            dispatch_tick,
            name="dispatch_tick",
            second=EVERY_SECOND,
            run_at_startup=True,
            unique=True,
            keep_result=0,
            max_tries=1,
            timeout=30,
        ),
    )

    on_startup = on_startup
    on_shutdown = on_shutdown
    on_job_start = on_job_start
    on_job_end = on_job_end

    #: "+2" 给 dispatch_tick（以及短暂交叠的收尾任务）留出的槽位——真正的识题并发上限
    #: 是 extract_document 自己在领取租约之前做的、非阻塞的模块级计数器准入检查
    #: （`ctx["running"] >= settings.extraction_worker_max_jobs`），不是这个 arq 层面
    #: 的 max_jobs：超发的任务立刻返回而不是占住一个 arq 槽位空等。
    max_jobs = app_settings.extraction_worker_max_jobs + 2
    #: 见模块 docstring 坑 2：必须 ≤ 0.5，否则 1Hz 的 dispatch_tick 会漏拍。
    poll_delay = 0.5
    job_timeout = 3600
    #: 见模块 docstring 坑 1：类级别默认值也要是 0，双保险——`functions`/`cron_jobs`
    #: 里每一条已经各自显式声明过，这里是"万一以后有人忘了在新任务上写"的兜底。
    keep_result = 0
    max_tries = 1
    retry_jobs = False
    allow_abort_jobs = False
    health_check_interval = 30
    log_results = False
    #: 必须严格小于 deploy/docker-compose.yml 的 `stop_grace_period: 120s`（尚未接线,
    #: 但这条数值关系现在就要成立）——SIGTERM 后立即停止领新任务，给在跑的任务最多这
    #: 么多秒收尾，超时才取消；`on_shutdown` 释放每把租约是一个约 5ms 的短事务，
    #: 100 + 5ms 级别的收尾时间距 120s 还有约 19 秒余量。
    job_completion_wait = app_settings.extraction_shutdown_wait_seconds


__all__ = ["EVERY_SECOND", "WorkerSettings"]
