"""遍历 Base.metadata，断言除白名单外每张表都有 tenant_id（docs/rebuild/04 §6）。

放在 unit/ 而不是 integration/——只读 Base.metadata，不需要任何数据库连接。
jianti_adapters 允许碰 sqlalchemy（只有 jianti_domains 不允许，见 backend/setup.cfg
的 domain-purity 契约），所以这条测试可以断网跑。

白名单只有 tenants / users / alembic_version 三张——决策 1：tenant_id 全表 NOT NULL，
没有例外，平台公共题库挂在 kind='platform' 的那个租户下，不是靠 tenant_id 可空表达。
"""

from __future__ import annotations

from sqlalchemy import ForeignKeyConstraint
from sqlalchemy.sql.schema import Table

import jianti_adapters.db.models  # noqa: F401 -- 必须 import 才能让 40 张表注册进 metadata
from jianti_adapters.db.base import Base

#: alembic_version 是 Alembic 自己建的表，不受这条规则约束；tenants/users 是身份域的根，
#: 本身就是"谁是谁的租户"这个问题的答案，不可能再有 tenant_id 指向自己。
WHITELIST = frozenset({"tenants", "users", "alembic_version"})


def _business_tables() -> dict[str, Table]:
    return {name: table for name, table in Base.metadata.tables.items() if name not in WHITELIST}


def test_every_business_table_has_tenant_id() -> None:
    missing = [name for name, table in _business_tables().items() if "tenant_id" not in table.columns]
    assert missing == [], f"缺 tenant_id 的表: {missing}"


def test_tenant_id_is_not_nullable() -> None:
    nullable = [
        name
        for name, table in _business_tables().items()
        if "tenant_id" in table.columns and table.columns["tenant_id"].nullable
    ]
    assert nullable == [], f"tenant_id 可空的表（违反决策 1）: {nullable}"


def test_tenant_id_is_indexed() -> None:
    """每个 tenant_id 都必须是某个索引的首列——不然「按租户过滤」在真实数据量下会全表扫描。

    TenantScoped mixin 用 mapped_column(..., index=True) 保证这一点；这里做结构性验证，
    防止未来有人手写模型时漏掉。
    """
    not_indexed = []
    for name, table in _business_tables().items():
        if "tenant_id" not in table.columns:
            continue
        covered = any(index.columns.keys()[0] == "tenant_id" for index in table.indexes)
        # TenantSettings 等以 tenant_id 为主键的表，主键本身已经是索引。
        is_pk_first_column = list(table.primary_key.columns.keys())[:1] == ["tenant_id"]
        if not covered and not is_pk_first_column:
            not_indexed.append(name)
    assert not_indexed == [], f"tenant_id 没有索引覆盖的表: {not_indexed}"


def test_tenant_id_fk_is_restrict() -> None:
    """tenant_id 的外键删除策略必须是 RESTRICT——不允许删除租户时静默级联删光业务数据。"""
    wrong: list[tuple[str, str | None]] = []
    for name, table in _business_tables().items():
        if "tenant_id" not in table.columns:
            continue
        fk = next(
            (
                c
                for c in table.constraints
                if isinstance(c, ForeignKeyConstraint) and list(c.column_keys) == ["tenant_id"]
            ),
            None,
        )
        if fk is None:
            wrong.append((name, "no_fk"))
            continue
        (element,) = fk.elements
        if (element.ondelete or "").upper() != "RESTRICT":
            wrong.append((name, element.ondelete))
    assert wrong == [], f"tenant_id 外键策略不是 RESTRICT 的表: {wrong}"


def test_naming_convention_applied_to_every_constraint() -> None:
    """每个约束/索引都必须有名字，且前缀匹配它的类型——这是 enum_col() 的 name= 参数

    有没有漏填的唯一保险（docs/rebuild/04 §5 的命名约定）。
    """
    expected_prefix = {
        "PrimaryKeyConstraint": "pk_",
        "ForeignKeyConstraint": "fk_",
        "UniqueConstraint": "uq_",
        "CheckConstraint": "ck_",
    }
    unnamed = []
    for table in Base.metadata.tables.values():
        for constraint in table.constraints:
            prefix = expected_prefix.get(type(constraint).__name__)
            if prefix is None:
                continue
            name = constraint.name
            if not name or not str(name).startswith(prefix):
                unnamed.append((table.name, type(constraint).__name__, name))
        for index in table.indexes:
            if not index.name:
                unnamed.append((table.name, "Index", index.name))
    assert unnamed == [], f"命名约定未生效的约束/索引: {unnamed}"
