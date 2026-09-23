"""ID 生成。

目前只有一个用途：请求追踪 id（``new_request_id()``）。文档 §1.3 RFC7807 响应体里的
``requestId: "01JB2X..."`` 示例就是 ULID 的形状——26 个 Crockford Base32 字符，
前 48 位是毫秒时间戳、后 80 位是随机数，天然按时间字典序排列，比 UUID4 更适合当日志
主键（能直接按 id 排序看时间线，不需要额外的 created_at 索引）。

后续需要生成主键/幂等键的阶段（如 08 的 worker_id）如果也要 ULID，直接复用 ``new_ulid()``。
"""

from __future__ import annotations

import secrets

from jianti_core.time import now

#: Crockford Base32——没有 I/L/O/U，避免与数字或彼此形近的字母混淆。
_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"


def new_ulid() -> str:
    """生成一个 ULID：48 位毫秒时间戳 + 80 位随机数，编码成 26 个 Base32 字符。

    时间戳取自 ``jianti_core.time.now()``（全系统唯一时间源，``tests/unit/test_time_source.py``
    用 AST 扫描强制这一条），随机数取自 ``secrets.token_bytes``（ruff 的 ``S`` 规则禁止
    ``random`` 模块用在非模拟场景）。
    """
    timestamp_ms = int(now().timestamp() * 1000)
    randomness = secrets.token_bytes(10)
    value = (timestamp_ms << 80) | int.from_bytes(randomness, "big")

    chars = ["0"] * 26
    for i in range(25, -1, -1):
        chars[i] = _ALPHABET[value & 0x1F]
        value >>= 5
    return "".join(chars)


def new_request_id() -> str:
    """请求追踪 id。语义上是 ``new_ulid()`` 的别名，调用点用这个名字是为了自解释。"""
    return new_ulid()
