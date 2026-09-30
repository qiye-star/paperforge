"""阶段 14 / 迁移 0021 的模型形状（不连数据库）：新表、新列、部分索引谓词与枚举 CHECK。"""

from __future__ import annotations

from sqlalchemy import CheckConstraint, Index, Table

import jianti_adapters.db.models  # noqa: F401
from jianti_adapters.db.base import Base


def _table(name: str) -> Table:
    return Base.metadata.tables[name]


def _index(table: str, name: str) -> Index:
    (idx,) = [i for i in _table(table).indexes if i.name == name]
    return idx


def test_new_columns_exist_with_expected_nullability() -> None:
    assert _table("tenants").c.deleted_at.nullable
    assert not _table("model_profiles").c.is_default.nullable
    assert _table("tag_catalog").c.parent_id.nullable
    assert not _table("tag_catalog").c.sort_order.nullable
    assert _table("tag_catalog").c.retired_at.nullable
    assert _table("questions").c.adopted_from_id.nullable


def test_partial_unique_indexes_have_predicates() -> None:
    cases = {
        ("invitations", "uq_invitations_tenant_id_email_pending"): "status = 'pending'",
        ("model_profiles", "uq_model_profiles_platform_default"): "is_default AND scope = 'platform'",
        ("questions", "uq_questions_adopted_from_id"): "adopted_from_id IS NOT NULL",
    }
    for (table, name), predicate in cases.items():
        idx = _index(table, name)
        assert idx.unique
        assert str(idx.dialect_options["postgresql"]["where"]) == predicate


def test_new_tables_are_tenant_scoped_and_use_check_enums() -> None:
    names = ("invitations", "audit_logs", "paper_preset_versions")
    for name in names:
        assert not _table(name).c.tenant_id.nullable
    checks = {c.name for t in names for c in _table(t).constraints if isinstance(c, CheckConstraint)}
    assert {
        "ck_invitations_invitations_role",
        "ck_invitations_invitations_status",
        "ck_audit_logs_audit_logs_actor_pool",
        "ck_paper_preset_versions_paper_preset_versions_status",
        "ck_paper_preset_versions_version_positive",
    } <= checks
