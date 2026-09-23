"""退避/熔断必须与旧系统逐值一致——期望值抄自 tests/extraction-retry.test.mjs。"""
import pytest

from jianti_domains.ingestion.retry import (
    BACKOFF_SECONDS,
    CIRCUIT_THRESHOLD,
    MAX_ATTEMPTS,
    circuit_message,
    clamp_concurrency,
    effective_attempt,
    record_failure,
    retry_delay_seconds,
    should_pause,
)


def test_backoff_sequence_matches_legacy_value_by_value() -> None:
    assert BACKOFF_SECONDS == (5, 15, 30, 60, 120, 300, 600, 900)
    # 旧实现 steps[min(max(attempt-1,0),7)]：attempt=1 落在 5 秒，不是规格文档写的 15 秒
    assert retry_delay_seconds(1, retry_after_seconds=None, rnd=0.0) == 5.0
    assert retry_delay_seconds(4, retry_after_seconds=None, rnd=0.0) == 60.0
    assert retry_delay_seconds(8, retry_after_seconds=None, rnd=0.0) == 900.0
    assert retry_delay_seconds(99, retry_after_seconds=None, rnd=0.0) == 900.0
    assert retry_delay_seconds(0, retry_after_seconds=None, rnd=0.0) == 5.0

def test_jitter_matches_legacy_formula() -> None:
    # 旧：seconds*1000 + floor(rnd * min(5000, seconds*200)) 毫秒
    assert retry_delay_seconds(1, retry_after_seconds=None, rnd=1.0) == pytest.approx(6.0)
    assert retry_delay_seconds(4, retry_after_seconds=None, rnd=1.0) == pytest.approx(65.0)
    assert retry_delay_seconds(8, retry_after_seconds=None, rnd=0.5) == pytest.approx(902.5)

def test_retry_after_wins_and_is_capped_at_half_an_hour() -> None:
    assert retry_delay_seconds(1, retry_after_seconds=42, rnd=1.0) == 42.0
    assert retry_delay_seconds(1, retry_after_seconds=3600, rnd=0.0) == 1800.0
    # Finding A fix: retry_after_seconds=0 or negative must fall through to backoff, not short-circuit
    assert retry_delay_seconds(1, retry_after_seconds=0, rnd=0.0) == 5.0
    assert retry_delay_seconds(1, retry_after_seconds=-5, rnd=0.0) == 5.0

def test_effective_attempt_covers_pre_activation_failures() -> None:
    # 凭据解密失败发生在 run 激活之前，run_attempt 停在 0，只有 job_attempt 在走
    assert effective_attempt(0, 1) == 1
    assert effective_attempt(0, 8) == 8
    assert effective_attempt(5, 2) == 6

def test_attempt_ceiling() -> None:
    assert MAX_ATTEMPTS == 8
    assert should_pause(7) is False
    assert should_pause(8) is True

def test_circuit_trips_on_third_consecutive_failure() -> None:
    assert CIRCUIT_THRESHOLD == 3
    assert record_failure(0) == (1, False)
    assert record_failure(1) == (2, False)
    assert record_failure(2) == (3, True)
    assert record_failure(-4) == (1, False)      # 旧实现对非法值先钳到 0 再 +1

def test_circuit_message_is_chinese_and_truncated() -> None:
    msg = circuit_message("模型连续 90 秒没有输出")
    assert msg.startswith("连续 3 次识别请求失败，已暂停全部任务。")
    assert "最近错误：模型连续 90 秒没有输出" in msg
    assert len(circuit_message("错" * 5000)) == 1000
    # Finding B fix: circuit message must use curly quotation marks (U+201C/U+201D), not straight ASCII quotes
    assert "“全部开始”" in msg  # curly quotes, not straight quotes

def test_concurrency_is_clamped_to_one_hundred() -> None:
    assert clamp_concurrency(0) == 1 and clamp_concurrency(2) == 2
    assert clamp_concurrency(101) == 100 and clamp_concurrency(-7) == 1

