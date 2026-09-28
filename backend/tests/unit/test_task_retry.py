"""``jianti_domains.task_retry``（docs/plan/13 R4）：退避 / 熔断的纯逻辑从 ``ingestion/retry.py`` 上提到顶层，

批改队列（``teaching``）与识题队列（``ingestion``）共用；逐值行为由 08 的 ``test_retry_circuit.py``
钉死（经 ``ingestion.retry`` 的回导出跑），这里只锁「是同一个对象」与带「识别」字样的文案留在原处。
"""

from __future__ import annotations

from jianti_domains import task_retry
from jianti_domains.ingestion import retry as ingestion_retry

_LIFTED = (
    "BACKOFF_SECONDS",
    "MAX_ATTEMPTS",
    "CIRCUIT_THRESHOLD",
    "RETRY_AFTER_CAP_SECONDS",
    "MIN_CONCURRENCY",
    "MAX_CONCURRENCY",
    "retry_delay_seconds",
    "effective_attempt",
    "should_pause",
    "record_failure",
    "reset_failure_streak",
    "clamp_concurrency",
)


def test_ingestion_retry_reexports_the_same_objects() -> None:
    for name in _LIFTED:
        assert getattr(ingestion_retry, name) is getattr(task_retry, name), name


def test_extraction_wording_stays_in_ingestion() -> None:
    """``circuit_message`` 写死了「识别请求」，批改另有自己的文案——不上提。"""
    assert not hasattr(task_retry, "circuit_message")
    assert "识别" in ingestion_retry.circuit_message("x")


def test_record_failure_trips_at_threshold() -> None:
    assert task_retry.record_failure(2, threshold=3) == (3, True)
    assert task_retry.record_failure(0, threshold=3) == (1, False)
