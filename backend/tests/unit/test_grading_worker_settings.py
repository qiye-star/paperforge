"""``jianti_worker.grading_settings.GradingWorkerSettings`` 的静态断言（docs/plan/13 R6，Task 6c）。

照 ``test_worker_settings.py``：断网可跑，只检查 arq 认识的那些类属性。额外钉住两条批改独有的关系：
队列名来自 ``pool.GRADING_QUEUE_NAME``；
cron 名与识题 worker 的不同（arq 的 cron 唯一 id 是 ``"{name}:{ms}"``）。
"""

from __future__ import annotations

from arq.cron import CronJob
from arq.worker import Function

from jianti_adapters.queue.pool import GRADING_QUEUE_NAME, QUEUE_NAME
from jianti_core.config import settings as app_settings
from jianti_worker.grading_settings import GradingWorkerSettings
from jianti_worker.lifecycle import on_job_end, on_job_start, on_shutdown, on_startup
from jianti_worker.settings import EVERY_SECOND, WorkerSettings


def test_queue_name_is_the_grading_queue() -> None:
    assert GradingWorkerSettings.queue_name == GRADING_QUEUE_NAME == "jianti:grade"
    assert GradingWorkerSettings.queue_name != QUEUE_NAME


def test_grade_submission_function_never_keeps_a_result() -> None:
    assert len(GradingWorkerSettings.functions) == 1
    function = GradingWorkerSettings.functions[0]
    assert isinstance(function, Function)
    assert function.name == "grade_submission"
    assert function.keep_result_s == 0
    assert function.max_tries == 1


def test_class_level_defaults_are_safe() -> None:
    assert GradingWorkerSettings.keep_result == 0
    assert GradingWorkerSettings.max_tries == 1
    assert GradingWorkerSettings.retry_jobs is False
    assert GradingWorkerSettings.allow_abort_jobs is False
    assert GradingWorkerSettings.poll_delay <= 0.5


def test_grading_dispatch_tick_cron_is_unique_every_second() -> None:
    assert len(GradingWorkerSettings.cron_jobs) == 1
    cron_job = GradingWorkerSettings.cron_jobs[0]
    assert isinstance(cron_job, CronJob)
    assert cron_job.name == "grading_dispatch_tick"
    assert cron_job.second == EVERY_SECOND
    assert cron_job.unique is True
    assert cron_job.run_at_startup is True
    assert cron_job.keep_result_s == 0
    assert cron_job.max_tries == 1


def test_cron_names_differ_between_the_two_workers() -> None:
    grading = {job.name for job in GradingWorkerSettings.cron_jobs}
    extraction = {job.name for job in WorkerSettings.cron_jobs}
    assert grading.isdisjoint(extraction)


def test_job_completion_wait_is_strictly_under_the_compose_stop_grace_period() -> None:
    """compose ``grading-worker`` 的 ``stop_grace_period: 120s``。"""
    assert GradingWorkerSettings.job_completion_wait < 120
    assert GradingWorkerSettings.job_completion_wait == app_settings.grading_shutdown_wait_seconds


def test_max_jobs_reserves_two_slots() -> None:
    assert GradingWorkerSettings.max_jobs == app_settings.grading_worker_max_jobs + 2


def test_lifecycle_hooks_are_shared_with_the_extraction_worker() -> None:
    assert GradingWorkerSettings.on_startup is on_startup
    assert GradingWorkerSettings.on_shutdown is on_shutdown
    assert GradingWorkerSettings.on_job_start is on_job_start
    assert GradingWorkerSettings.on_job_end is on_job_end
