"""``jianti_worker.settings.WorkerSettings`` 的静态断言。断网可跑——不连 Redis、

不连 PostgreSQL：``RedisSettings.from_dsn()`` 只解析 URL 字符串,不建立任何真实连接
（arq 的惰性连接语义,见 `jianti_adapters/queue/progress.py::ProgressBus.create()` 的
同款说明）,`func()`/`cron()` 只是构造两个 dataclass,同样不碰网络。

覆盖 stage 08 T14 brief 明确点名的每一条 arq 0.28.0 陷阱：

1. ``keep_result_s == 0``——否则一份文档完成之后,结果键会在过期之前挡住下一次入队。
2. ``poll_delay <= 0.5``——否则 dispatch_tick 这种 1Hz cron 会漏拍。
3. ``max_tries == 1`` / ``retry_jobs is False``——重试语义完全归 document_jobs 自己的
   状态机,不能有两套重试引擎打架。
4. cron job 配置成每秒都跑（``second == EVERY_SECOND``，即 0-59 全部 60 个值）。
5. ``job_completion_wait < 120``——必须严格小于 deploy/docker-compose.yml 的
   ``stop_grace_period: 120s``（该文件尚未接线，但这条数值关系现在就要成立）。
"""

from __future__ import annotations

from arq.cron import CronJob
from arq.worker import Function

from jianti_core.config import settings as app_settings
from jianti_worker.settings import EVERY_SECOND, WorkerSettings


def test_extract_document_function_never_keeps_a_result() -> None:
    """arq 0.28 坑 1：``enqueue_job`` 在 ``arq:job:<id>`` 或 ``arq:result:<id>`` 任一

    存在时都会返回 None——``keep_result=0`` 是同一份文档能在完成后立刻被再次入队的
    前提条件。
    """
    assert len(WorkerSettings.functions) == 1
    function = WorkerSettings.functions[0]
    assert isinstance(function, Function)
    assert function.name == "extract_document"
    assert function.keep_result_s == 0
    assert function.max_tries == 1


def test_class_level_keep_result_and_retry_defaults_match() -> None:
    """类级别默认值是"万一以后有人忘了在新任务上写"的兜底,不是唯一的防线，

    但仍然必须是安全值。
    """
    assert WorkerSettings.keep_result == 0
    assert WorkerSettings.max_tries == 1
    assert WorkerSettings.retry_jobs is False
    assert WorkerSettings.allow_abort_jobs is False


def test_poll_delay_stays_at_or_under_half_a_second() -> None:
    """arq 0.28 坑 2：``heart_beat()`` 用 ``max(poll_delay_s, 0.5)`` 算 cron 检查窗口——

    超过 0.5 会让 1Hz 的 dispatch_tick 漏拍/抖动。
    """
    assert WorkerSettings.poll_delay <= 0.5


def test_dispatch_tick_cron_runs_every_second_and_is_unique() -> None:
    assert len(WorkerSettings.cron_jobs) == 1
    cron_job = WorkerSettings.cron_jobs[0]
    assert isinstance(cron_job, CronJob)
    assert cron_job.name == "dispatch_tick"
    assert cron_job.second == EVERY_SECOND
    assert len(EVERY_SECOND) == 60
    assert cron_job.unique is True
    assert cron_job.run_at_startup is True
    assert cron_job.keep_result_s == 0
    assert cron_job.max_tries == 1


def test_job_completion_wait_is_strictly_under_the_compose_stop_grace_period() -> None:
    """``deploy/docker-compose.yml`` 的 ``stop_grace_period: 120s`` 还没接线，但这条

    数值关系必须现在就成立——``job_completion_wait`` 之后还要留时间给
    ``on_shutdown`` 释放租约、arq 自身的收尾。
    """
    assert WorkerSettings.job_completion_wait < 120
    assert WorkerSettings.job_completion_wait == app_settings.extraction_shutdown_wait_seconds


def test_lifecycle_hooks_are_plain_functions_not_bound_methods() -> None:
    """arq 0.28 坑 3：``get_kwargs()`` 直接读 ``WorkerSettings.__dict__``——模块级函数

    原样赋进类体取出来还是普通可调用对象,不需要 ``staticmethod``。断言它们不是
    ``classmethod``/``staticmethod`` 描述符包出来的奇怪形状,而是直接可调用。
    """
    for hook in (
        WorkerSettings.on_startup,
        WorkerSettings.on_shutdown,
        WorkerSettings.on_job_start,
        WorkerSettings.on_job_end,
    ):
        assert callable(hook)
        assert not isinstance(hook, (staticmethod, classmethod))


def test_worker_max_jobs_reserves_two_slots_for_dispatch_and_drain() -> None:
    assert WorkerSettings.max_jobs == app_settings.extraction_worker_max_jobs + 2


def test_queue_name_matches_the_arq_task_queue_pool_module() -> None:
    """settings.py/dispatch.py/pool.py 三处都要用同一个队列名——单一来源在

    ``jianti_adapters.queue.pool.QUEUE_NAME``。
    """
    from jianti_adapters.queue.pool import QUEUE_NAME

    assert WorkerSettings.queue_name == QUEUE_NAME
