"""全层共用的 fixture 与 pytest 配置钩子。

自动给 tests/integration/** 下的每个测试打 ``integration`` mark，这样贡献者不需要
在每个测试函数上手写 ``@pytest.mark.integration``——目录本身就是分类依据
（backend/tests/CLAUDE.md 的分层约定）。
"""

from __future__ import annotations

from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING

import pytest

if TYPE_CHECKING:
    from _pytest.config import Config
    from _pytest.nodes import Item


def pytest_collection_modifyitems(config: Config, items: list[Item]) -> None:
    integration_dir = Path(__file__).parent / "integration"
    for item in items:
        if integration_dir in Path(item.fspath).parents:
            item.add_marker(pytest.mark.integration)


@pytest.fixture
def fixed_now() -> datetime:
    """一个确定性的时间点，供需要断言具体时间戳的测试使用。"""
    return datetime(2026, 1, 1, 12, 0, 0, tzinfo=UTC)
