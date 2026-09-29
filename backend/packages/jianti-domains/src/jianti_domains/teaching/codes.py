"""作业码生成（docs/plan/13 全局约束，照旧 ``lib/school-workflow.ts`` 的 8 位码）。

字母表去掉易混的 ``0/1/I/O``，恰好 32 个字符——``byte % 32`` 在 256 个取值上均匀，没有取模偏差。
唯一性由 ``assignments.assignment_code`` 的唯一约束保证，调用方撞约束就重新生成（最多 10 次，
仍失败抛 ``AssignmentCodeExhaustedError``）；本模块只负责「随机、合法」。``rand`` 可注入，测试给定字节。
"""

from __future__ import annotations

import secrets
from collections.abc import Callable
from typing import Final

ASSIGNMENT_CODE_ALPHABET: Final = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"
ASSIGNMENT_CODE_LENGTH: Final = 8


def generate_assignment_code(rand: Callable[[int], bytes] = secrets.token_bytes) -> str:
    """取 ``ASSIGNMENT_CODE_LENGTH`` 个随机字节，每个 ``% 32`` 映射到字母表。"""
    return "".join(
        ASSIGNMENT_CODE_ALPHABET[byte % len(ASSIGNMENT_CODE_ALPHABET)]
        for byte in rand(ASSIGNMENT_CODE_LENGTH)
    )


def normalize_assignment_code(raw: str) -> str:
    """学生输入的码：去掉空白与连字符、转大写（码本身只有大写字母和数字）。"""
    return "".join(ch for ch in raw if not ch.isspace() and ch not in "-－—").upper()
