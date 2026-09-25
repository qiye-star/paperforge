"""页面覆盖判定——``POST /documents/{id}/pages`` 确认上传时唯一的决策点。

冻结自 ``docs/plan/10-教师端-导入与审核-实施计划.md`` §1.3（伪代码逐字实现），取代 06
阶段那条"只要该页码已存在任何一行页面记录就拒绝覆盖"的粗粒度逻辑——它既不看 checksum，
也不看是否真的有下游数据引用这一页，比 ``docs/rebuild/10`` §三的本意更严格。

三分支：

- ``LOCKED``：有下游数据（已识别/已框选）→ 拒绝覆盖，抛 ``page_content_locked``。**优先于
  其余两支，即使 checksum 相同**——判定顺序就是下面 ``if`` 的顺序。
- ``NOOP``：checksum 有值且与既有页相同 → 原样返回已有页面，**不做任何写入**。这让上传
  因网络中断后的重试变得安全：重试落到同一页、同一内容，得到同一行，而不是撞唯一约束或
  反复重建。
- ``OVERWRITE``：其余情况 → 删旧插新。

纯函数、零 IO、不 import SQLAlchemy——``has_downstream_data`` 由调用方（``jianti_api``
路由）从三次存在性查询的结果翻译而来，checksum 也从查出来的 ORM 行翻译而来。这样单测
断网可跑（``tests/CLAUDE.md`` 的 unit/ 约定）。
"""

from __future__ import annotations

from enum import StrEnum


class PageOverwriteDecision(StrEnum):
    """确认页面上传查到既有页面行后的三种走向（实施计划 §1.3 的冻结表）。"""

    #: checksum 相同（且有值）→ 原样返回已有页面，不做任何写入。
    NOOP = "noop"
    #: checksum 不同（或无法比较）且无下游数据 → 允许替换。
    OVERWRITE = "overwrite"
    #: 有下游数据 → 拒绝覆盖（抛 ``page_content_locked``）。
    LOCKED = "locked"


def decide_page_overwrite(
    *,
    existing_checksum: str | None,
    new_checksum: str | None,
    has_downstream_data: bool,
) -> PageOverwriteDecision:
    """``existing_checksum`` 是既有页面行的 checksum（没有既存行时为 ``None``）。

    ``new_checksum`` 是本次请求带来的 checksum（``ConfirmPageUploadRequest.checksum`` 是
    可选的，客户端可以不带）。注意 ``existing_checksum is not None`` 这个前置条件：两个
    ``None`` **不**构成"相同"——既有行没有 checksum 说明它是历史数据/无法确认内容一致，
    这时把这次上传当成替换更诚实，而不是错误地宣称"内容没变"。
    """
    if has_downstream_data:
        return PageOverwriteDecision.LOCKED
    if existing_checksum is not None and existing_checksum == new_checksum:
        return PageOverwriteDecision.NOOP
    return PageOverwriteDecision.OVERWRITE
