"""R4：全系统只有一个时间源。ruff 的 flake8-tidy-imports banned-api 已经在

lint 阶段拦截 ``datetime.datetime.now`` / ``datetime.datetime.utcnow``（见
backend/pyproject.toml），这条测试是独立于 ruff 配置的第二道保险——即使有人以后
不小心改动了 pyproject.toml 里的 banned-api 配置，这条测试依然会红。

用 AST 而不是 grep：``grep "\\.now()"`` 会对 ``jianti_core.time.now()`` 这个
合法调用报假阳性；而 ``now()`` 作为裸函数调用（``from jianti_core.time import now``
之后的用法）在语法上是 ``ast.Name`` 调用，不是 ``ast.Attribute`` 调用，天然不会被
下面只扫描属性调用的检测逻辑命中，不需要额外维护白名单逻辑区分两者。
"""

from __future__ import annotations

import ast
from pathlib import Path

_BACKEND_ROOT = Path(__file__).resolve().parents[2]
_PACKAGES_SRC = _BACKEND_ROOT / "packages"

#: 唯一允许出现 .now() 的文件——time.py 自己的实现。
_ALLOWED_FILE = "jianti_core/time.py"

_BANNED_ATTRS = frozenset({"now", "utcnow"})


def _iter_source_files() -> list[Path]:
    return sorted(_PACKAGES_SRC.glob("*/src/**/*.py"))


def _find_banned_calls(path: Path) -> list[str]:
    tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    hits = []
    for node in ast.walk(tree):
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr in _BANNED_ATTRS
        ):
            hits.append(f"{path}:{node.lineno}: .{node.func.attr}()")
    return hits


def test_no_naive_datetime_now_in_sources() -> None:
    source_files = _iter_source_files()
    assert source_files, "没扫描到任何源文件，检查 _PACKAGES_SRC 路径是否正确"

    violations: list[str] = []
    for path in source_files:
        if path.as_posix().endswith(_ALLOWED_FILE):
            continue
        violations.extend(_find_banned_calls(path))

    assert violations == [], "发现裸 .now()/.utcnow() 调用，应改用 jianti_core.time.now():\n" + "\n".join(
        violations
    )


def test_time_py_itself_only_calls_datetime_now_once() -> None:
    """反向对照：确认白名单文件真的存在且确实是 .now() 的合法来源，

    不是因为路径拼错导致上一条测试对谁都没检查到。
    """
    time_py = _PACKAGES_SRC / "jianti-core" / "src" / _ALLOWED_FILE
    assert time_py.exists(), f"{time_py} 不存在，_ALLOWED_FILE 路径可能已经过期"
    hits = _find_banned_calls(time_py)
    assert len(hits) == 1
