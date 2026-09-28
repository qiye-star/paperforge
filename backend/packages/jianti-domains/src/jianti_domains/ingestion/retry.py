"""识题任务调度的退避/熔断——纯逻辑本体已上提到 ``jianti_domains.task_retry``（docs/plan/13 R4）。

这里只回导出那些名字（08 的调用方与测试照旧从这里 import），并保留识题专用的两条文案：
``circuit_message``（「连续 N 次识别请求失败…」）与 ``LEASE_INTERRUPTED_MESSAGE``——批改队列有自己的文案，
不共用。
"""

from typing import Final

from jianti_domains.task_retry import BACKOFF_SECONDS as BACKOFF_SECONDS
from jianti_domains.task_retry import CIRCUIT_THRESHOLD as CIRCUIT_THRESHOLD
from jianti_domains.task_retry import MAX_ATTEMPTS as MAX_ATTEMPTS
from jianti_domains.task_retry import MAX_CONCURRENCY as MAX_CONCURRENCY
from jianti_domains.task_retry import MIN_CONCURRENCY as MIN_CONCURRENCY
from jianti_domains.task_retry import RETRY_AFTER_CAP_SECONDS as RETRY_AFTER_CAP_SECONDS
from jianti_domains.task_retry import clamp_concurrency as clamp_concurrency
from jianti_domains.task_retry import effective_attempt as effective_attempt
from jianti_domains.task_retry import record_failure as record_failure
from jianti_domains.task_retry import reset_failure_streak as reset_failure_streak
from jianti_domains.task_retry import retry_delay_seconds as retry_delay_seconds
from jianti_domains.task_retry import should_pause as should_pause

LEASE_INTERRUPTED_MESSAGE: Final = "工作进程中断，等待自动恢复"

_CIRCUIT_TEMPLATE: Final = (
    "连续 {threshold} 次识别请求失败，已暂停全部任务。"
    '请检查网络或模型 API 后点击“全部开始”。最近错误：{message}'
)


def circuit_message(last_error: str, *, threshold: int = CIRCUIT_THRESHOLD) -> str:
    """生成熔断消息，中文，截断到 1000 字。

    ``threshold`` 必须由调用方显式传入**真正生效的**那个阈值。终审复核 new minor A：
    这里原来无条件把领域常量 ``CIRCUIT_THRESHOLD``（3）格式化进文案，而真正做出暂停
    决定的 ``jianti_adapters.queue.circuit.record_extraction_failure`` 读的是
    ``settings.extraction_circuit_threshold``——一个本阶段专门加出来、供运营在上游抽风
    时临时放宽的环境变量。运营把它调成 5，教师看到的仍然是"连续 3 次…"，一个静默的谎。

    默认值保留 ``CIRCUIT_THRESHOLD`` 是为了让这个函数在领域层仍然是自足的纯函数
    （与 ``record_failure(streak, *, threshold=CIRCUIT_THRESHOLD)`` 同一个形状：默认值
    给单测与领域内调用方用，适配层一律显式传运行时值，见 Ruling 2）。
    """
    return _CIRCUIT_TEMPLATE.format(threshold=threshold, message=last_error)[:1000]
