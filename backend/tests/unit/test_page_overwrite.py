"""``jianti_domains.ingestion.page_overwrite`` 的单元测试。

冻结的三分支决策（``docs/plan/10-教师端-导入与审核-实施计划.md`` §1.3 的伪代码逐字实现）：

- ``LOCKED`` 优先于一切——**即使 checksum 相同**，只要有下游数据就拒绝覆盖；
- ``NOOP`` 只在 checksum 相同且**有值**时成立（``None`` 不等于 ``None``）；
- 其余一律 ``OVERWRITE``（包括 ``existing_checksum``/``new_checksum`` 任一为 ``None``）。

这不是纯函数自己发明的优先级：伪代码的 ``if`` 顺序就是判定顺序，``LOCKED`` 的 ``if`` 在最前。
把它钉在参数化测试里，免得后来者"顺手"把 checksum 相等提到前面，从而让一次断网重试
（同 checksum + 已有下游）从 409 变成静默 NOOP。
"""

from __future__ import annotations

import pytest

from jianti_domains.ingestion.page_overwrite import (
    PageOverwriteDecision,
    decide_page_overwrite,
)


@pytest.mark.parametrize(
    ("existing_checksum", "new_checksum"),
    [
        ("aaa", "bbb"),  # 内容不同 + 有下游 —— 规格描述的主场景
        ("aaa", "aaa"),  # 内容相同 + 有下游 —— LOCKED 优先于 NOOP，是本测试的重点
        (None, "bbb"),
        (None, None),
        ("aaa", None),
    ],
)
def test_downstream_data_locks_regardless_of_checksums(
    existing_checksum: str | None, new_checksum: str | None
) -> None:
    """有下游数据 → 一律 ``LOCKED``，checksum 是否相同不影响结果。"""
    assert (
        decide_page_overwrite(
            existing_checksum=existing_checksum,
            new_checksum=new_checksum,
            has_downstream_data=True,
        )
        is PageOverwriteDecision.LOCKED
    )


def test_same_checksum_without_downstream_is_noop() -> None:
    """内容未变且无下游数据 → ``NOOP``（断网重试幂等返回已有页面，不写任何东西）。"""
    assert (
        decide_page_overwrite(
            existing_checksum="aaa", new_checksum="aaa", has_downstream_data=False
        )
        is PageOverwriteDecision.NOOP
    )


@pytest.mark.parametrize(
    ("existing_checksum", "new_checksum"),
    [
        ("aaa", "bbb"),  # 内容变了，无下游 → 允许替换
        (None, "bbb"),  # 既有行没有 checksum（历史数据/客户端没传）→ 只能替换
        ("aaa", None),  # 本次没带 checksum，无从判定相同 → 走替换
        (None, None),  # 两边都没有 checksum —— None == None 不算"相同"
    ],
)
def test_otherwise_overwrites(
    existing_checksum: str | None, new_checksum: str | None
) -> None:
    """无下游数据且不满足 NOOP → ``OVERWRITE``。"""
    assert (
        decide_page_overwrite(
            existing_checksum=existing_checksum,
            new_checksum=new_checksum,
            has_downstream_data=False,
        )
        is PageOverwriteDecision.OVERWRITE
    )
