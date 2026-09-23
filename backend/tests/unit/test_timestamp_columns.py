"""R4：每个 DateTime 列必须是 timezone=True，且没有列带 server_default。

见 docs/rebuild/04 §3——混用应用时钟（jianti_core.time.now()）与数据库时钟
（server_default=func.now()）是租约/退避语义静默出错的根源，这里在类型层面
结构性排除掉后者，而不是靠代码审查记住。
"""

from __future__ import annotations

from sqlalchemy import DateTime

import jianti_adapters.db.models  # noqa: F401 -- 注册全部 40 张表
from jianti_adapters.db.base import Base


def test_all_timestamp_columns_are_timezone_aware() -> None:
    naive = []
    for table in Base.metadata.tables.values():
        for column in table.columns:
            if isinstance(column.type, DateTime) and not column.type.timezone:
                naive.append(f"{table.name}.{column.name}")
    assert naive == [], f"缺 timezone=True 的时间列: {naive}"


def test_no_column_has_server_default() -> None:
    """全库无 server_default——时间默认值统一由 jianti_core.time.now() 在应用层写入。"""
    with_server_default = []
    for table in Base.metadata.tables.values():
        for column in table.columns:
            if column.server_default is not None:
                with_server_default.append(f"{table.name}.{column.name}")
    assert with_server_default == [], f"带 server_default 的列: {with_server_default}"


def test_no_model_uses_bare_datetime_type() -> None:
    """任何 %_at 结尾的列都必须是 DateTime 类型——抓「忘了转成 timestamptz」的新列。"""
    wrong_type = []
    for table in Base.metadata.tables.values():
        for column in table.columns:
            if column.name.endswith("_at") and not isinstance(column.type, DateTime):
                wrong_type.append(f"{table.name}.{column.name} ({column.type})")
    assert wrong_type == [], f"名字像时间戳但类型不是 DateTime 的列: {wrong_type}"
