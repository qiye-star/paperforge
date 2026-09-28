"""``jianti_domains.teaching.codes``：作业码（docs/plan/13 全局约束：8 位、字母表去掉易混的 0/1/I/O）。"""

from __future__ import annotations

from jianti_domains.teaching.codes import (
    ASSIGNMENT_CODE_ALPHABET,
    ASSIGNMENT_CODE_LENGTH,
    generate_assignment_code,
)


def test_alphabet_and_length_are_the_frozen_values() -> None:
    assert ASSIGNMENT_CODE_ALPHABET == "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"
    assert len(ASSIGNMENT_CODE_ALPHABET) == 32
    assert ASSIGNMENT_CODE_LENGTH == 8


def test_code_has_length_8_and_only_alphabet_characters() -> None:
    code = generate_assignment_code()
    assert len(code) == 8
    assert set(code) <= set(ASSIGNMENT_CODE_ALPHABET)


def test_all_zero_bytes_map_to_first_letter() -> None:
    assert generate_assignment_code(lambda n: bytes(n)) == "22222222"


def test_byte_is_taken_modulo_32() -> None:
    """256 是 32 的整数倍，``byte % 32`` 没有取模偏差。"""
    raw = bytes([31, 32, 63, 255, 1, 33, 0, 64])
    assert generate_assignment_code(lambda n: raw[:n]) == "Z2ZZ3322"


def test_rand_is_asked_for_exactly_eight_bytes() -> None:
    asked: list[int] = []

    def _rand(n: int) -> bytes:
        asked.append(n)
        return bytes(n)

    generate_assignment_code(_rand)
    assert asked == [8]


def test_hundred_thousand_codes_never_contain_illegal_characters() -> None:
    allowed = set(ASSIGNMENT_CODE_ALPHABET)
    for _ in range(100_000):
        code = generate_assignment_code()
        assert len(code) == 8
        assert set(code) <= allowed
