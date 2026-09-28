"""批改 worker 的 arq ``GradingWorkerSettings``——
``arq jianti_worker.grading_settings.GradingWorkerSettings``。
docs/plan/13 R6，Task 6c。

独立进程（compose 服务 ``grading-worker``）、独立队列 ``jianti:grade``：一个 arq Worker 只消费一个队列，识题与
批改共用一个 worker 就得共用一个队列，一份几分钟的整卷识题会把一整批几秒钟的单题批改堵在后面。

每一条取值的理由都与识题的 ``jianti_worker/settings.py`` 相同（arq 0.28 的三个坑、``max_tries=1`` +
``retry_jobs=False`` 让重试只归 ``grading_runs`` 自己的状态机、``cron(unique=True)``），见那份模块 docstring。
这里只列不同之处：

- ``queue_name = GRADING_QUEUE_NAME``、任务 ``grade_submission``、cron ``grading_dispatch_tick``（名字不能与
  识题的 ``dispatch_tick`` 相同——arq 的 cron 唯一 id 是 ``"{name}:{ms}"``）。
- ``max_jobs = grading_worker_max_jobs + 2``：真正的并发上限是 ``grade_submission`` 自己的非阻塞准入检查，
  "+2" 留给 cron 与收尾交叠。
- ``job_completion_wait = grading_shutdown_wait_seconds``（100）：必须严格小于 compose ``grading-worker`` 的
  ``stop_grace_period: 120s``，``on_shutdown`` 才有时间经 ``ActiveLease.release`` 把租约还给队列。
- 健康检查键由 arq 按 ``queue_name`` 派生（``jianti:grade:health-check``），与识题 worker 的不冲突，
  compose 的 ``arq --check jianti_worker.grading_settings.GradingWorkerSettings`` 查的就是它。
"""

from __future__ import annotations

from arq import cron, func
from arq.connections import RedisSettings

from jianti_adapters.queue.pool import GRADING_QUEUE_NAME
from jianti_core.config import settings as app_settings
from jianti_worker.lifecycle import on_job_end, on_job_start, on_shutdown, on_startup
from jianti_worker.settings import EVERY_SECOND
from jianti_worker.tasks.grading import grade_submission
from jianti_worker.tasks.grading_dispatch import grading_dispatch_tick


class GradingWorkerSettings:
    """见模块 docstring。

    属性名必须原样匹配 ``arq.Worker.__init__`` 的形参名（``get_kwargs()`` 静默忽略多余的）。
    """

    redis_settings = RedisSettings.from_dsn(app_settings.redis_url)
    queue_name = GRADING_QUEUE_NAME
    functions = (func(grade_submission, name="grade_submission", keep_result=0, max_tries=1, timeout=3600),)
    cron_jobs = (
        cron(
            grading_dispatch_tick,
            name="grading_dispatch_tick",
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
    max_jobs = app_settings.grading_worker_max_jobs + 2
    poll_delay = 0.5
    job_timeout = 3600
    keep_result = 0
    max_tries = 1
    retry_jobs = False
    allow_abort_jobs = False
    health_check_interval = 30
    log_results = False
    job_completion_wait = app_settings.grading_shutdown_wait_seconds


__all__ = ["GradingWorkerSettings"]
