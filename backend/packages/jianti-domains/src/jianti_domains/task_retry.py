"""纯逻辑退避/熔断——租约任务调度的时序与容错（识题队列与批改队列共用）。

docs/plan/13 R4：从 ``jianti_domains.ingestion.retry`` 原样上提到顶层——批改队列（``teaching``）要用同一张
退避表与同一套熔断计数，而 domain-isolation 契约不许 ``teaching`` import ``ingestion``。``ingestion/retry.py``
改为回导出这里的名字，08 的调用方与测试一条不改；带「识别」字样的文案（``circuit_message``、
``LEASE_INTERRUPTED_MESSAGE``）留在原处，批改队列有自己的文案。

本模块回答：
- 「这个任务下次什么时候跑」——退避与 Retry-After 处理
- 「要不要停掉整个租户的队列」——熔断（连续 N 次失败）

与 billing/retry.py 的接缝：billing 回答「这个供应商 HTTP 响应能不能重试、
Retry-After 说了什么」（模型网关的事），本模块回答任务调度，
两者都不需要对方的任何东西。worker 负责组合：它可以同时 import 两者，
对每个请求取 billing 的 Retry-After，通过本模块的 retry_delay_seconds() 处理。
"""

from typing import Final

BACKOFF_SECONDS: Final[tuple[int, ...]] = (5, 15, 30, 60, 120, 300, 600, 900)
MAX_ATTEMPTS: Final = 8
CIRCUIT_THRESHOLD: Final = 3
RETRY_AFTER_CAP_SECONDS: Final = 1800
MIN_CONCURRENCY: Final = 1
MAX_CONCURRENCY: Final = 100


def retry_delay_seconds(attempt: int, *, retry_after_seconds: int | None, rnd: float) -> float:
    """旧 lib/extraction-retry.ts::retryDelayMs 的逐值移植（毫秒改秒）。

    注意索引是 attempt-1 不是 attempt——docs/rebuild/08 §2.2 的伪码写错了一位，
    照它写会让第一次重试从 5 秒变成 15 秒，验收的「逐值一致」直接不过。
    rnd 由调用方传入而不是这里 random()：保持纯函数，也绕开 ruff S311。
    """
    if retry_after_seconds is not None and retry_after_seconds > 0:
        return float(min(retry_after_seconds, RETRY_AFTER_CAP_SECONDS))
    base = BACKOFF_SECONDS[min(max(attempt - 1, 0), len(BACKOFF_SECONDS) - 1)]
    return base + rnd * min(5.0, base * 0.2)


def effective_attempt(run_attempt: int, job_attempt: int) -> int:
    """凭据解密失败发生在 run 被激活之前，此时 run_attempt 停在 0，
    只有 job_attempt 在走。两者取大才是真实尝试次数。"""
    return max(run_attempt + 1, job_attempt)


def should_pause(attempt: int) -> bool:
    """尝试次数达到上限后停止。"""
    return attempt >= MAX_ATTEMPTS


def record_failure(streak: int, *, threshold: int = CIRCUIT_THRESHOLD) -> tuple[int, bool]:
    """记录连续失败次数，返回 (新的 streak，是否应该熔断)。

    非法值（负数、非整数）先钳到 0 再加 1。
    """
    nxt = max(0, streak) + 1
    return nxt, nxt >= max(1, threshold)


def reset_failure_streak() -> int:
    """重置失败 streak 为 0。"""
    return 0


def clamp_concurrency(value: int) -> int:
    """并发数钳到 [1, 100]。"""
    return max(MIN_CONCURRENCY, min(value, MAX_CONCURRENCY))
