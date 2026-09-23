"""``jianti_core.ids`` —— ULID 生成的形状与不变量。"""

from __future__ import annotations

import re
from datetime import UTC, datetime

import pytest

from jianti_core import ids as ids_module
from jianti_core.ids import new_request_id, new_ulid

_ULID_RE = re.compile(r"^[0-9A-HJKMNP-TV-Z]{26}$")


def test_ulid_is_26_crockford_base32_chars() -> None:
    value = new_ulid()
    assert _ULID_RE.match(value), value


def test_ulid_excludes_ambiguous_letters() -> None:
    # Crockford Base32 去掉了 I/L/O/U，肉眼确认字母表里确实没有这四个。
    assert set("ILOU") & set(ids_module._ALPHABET) == set()


def test_ulids_are_collision_free() -> None:
    values = {new_ulid() for _ in range(10_000)}
    assert len(values) == 10_000


def test_lexicographic_order_matches_temporal_order(monkeypatch: pytest.MonkeyPatch) -> None:
    """时间戳部分是 ULID 的高位，字符串排序理应等价于生成时间排序。"""
    ticks = iter(
        [
            datetime(2024, 1, 1, 0, 0, 0, tzinfo=UTC),
            datetime(2024, 1, 1, 0, 0, 1, tzinfo=UTC),
            datetime(2024, 1, 1, 0, 0, 2, tzinfo=UTC),
        ]
    )
    monkeypatch.setattr(ids_module, "now", lambda: next(ticks))

    first, second, third = new_ulid(), new_ulid(), new_ulid()
    assert first < second < third


def test_new_request_id_is_a_ulid() -> None:
    assert _ULID_RE.match(new_request_id())


def test_timestamp_derived_from_core_time_source(monkeypatch: pytest.MonkeyPatch) -> None:
    """时间戳必须来自 jianti_core.time.now()，不是裸 datetime.now()——固定两个不同的时刻，
    确认两次生成的 ULID 时间戳前缀不同且保持严格递增，说明确实读了被 monkeypatch 的 now()。
    """
    earlier = datetime(2024, 6, 1, tzinfo=UTC)
    later = datetime(2024, 6, 1, 0, 0, 1, tzinfo=UTC)

    monkeypatch.setattr(ids_module, "now", lambda: earlier)
    first = new_ulid()
    monkeypatch.setattr(ids_module, "now", lambda: later)
    second = new_ulid()

    assert first[:10] != second[:10]
    assert first < second


def test_timestamp_component_matches_expected_epoch_millis(monkeypatch: pytest.MonkeyPatch) -> None:
    fixed = datetime(2024, 6, 1, tzinfo=UTC)
    monkeypatch.setattr(ids_module, "now", lambda: fixed)

    value = new_ulid()
    decoded = 0
    for char in value[:10]:
        decoded = (decoded << 5) | ids_module._ALPHABET.index(char)
    assert decoded == int(fixed.timestamp() * 1000)
