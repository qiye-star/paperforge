"""14：B 端运营与学校管理——软删除、邀请、审计、平台默认模型、预设版本、标签层级、采纳反查

Revision ID: 0021
Revises: 0020
Create Date: 2026-09-30

计划 docs/plan/14 的 R1 / R6 / R7，一次写完（避免 Wave B/C/D 并行分支的迁移冲突）：

- ``tenants.deleted_at``（R1，软删除不动 ``status`` 枚举）+ 部分索引（只索引已删除的行）。
- ``invitations``：``token_hash`` 唯一；同租户同邮箱至多一条 ``pending``（部分唯一索引）。
- ``audit_logs``：只追加；``(tenant_id, created_at DESC)`` 与 ``(action)`` 索引。
- ``model_profiles.is_default``：全库至多一行 ``scope='platform' AND is_default``（部分唯一索引）。
- ``paper_preset_versions``：平台租户下的预设版本，``UNIQUE(tenant_id, key, version)``。
- ``tag_catalog.parent_id / sort_order / retired_at``。
- ``questions.adopted_from_id``（自引用 SET NULL）+ 部分唯一索引（防重复采纳）。

新增枚举列一律 VARCHAR + 具名 CHECK（不建原生 ENUM 类型）。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision: str = "0021"
down_revision: str | Sequence[str] | None = "0020"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _enum(name: str, *values: str) -> sa.Enum:
    return sa.Enum(*values, name=name, native_enum=False, create_constraint=True, length=32)


def _timestamptz() -> sa.DateTime:
    return sa.DateTime(timezone=True)


def upgrade() -> None:
    # ── tenants.deleted_at ─────────────────────────────────────────────
    op.add_column("tenants", sa.Column("deleted_at", _timestamptz(), nullable=True))
    op.create_index(
        "ix_tenants_deleted_at",
        "tenants",
        ["deleted_at"],
        postgresql_where=sa.text("deleted_at IS NOT NULL"),
    )

    # ── invitations ────────────────────────────────────────────────────
    op.create_table(
        "invitations",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("email", sa.String(length=320), nullable=False),
        sa.Column("role", _enum("invitations_role", "school_admin", "teacher", "student"), nullable=False),
        sa.Column("token_hash", sa.String(length=64), nullable=False),
        sa.Column(
            "status",
            _enum("invitations_status", "pending", "accepted", "revoked", "expired"),
            nullable=False,
        ),
        sa.Column("expires_at", _timestamptz(), nullable=False),
        sa.Column("invited_by", sa.Uuid(), nullable=True),
        sa.Column("accepted_user_id", sa.Uuid(), nullable=True),
        sa.Column("accepted_at", _timestamptz(), nullable=True),
        sa.Column("casdoor_id", sa.String(length=255), nullable=True),
        sa.Column("created_at", _timestamptz(), nullable=False),
        sa.Column("updated_at", _timestamptz(), nullable=False),
        sa.ForeignKeyConstraint(
            ["tenant_id"], ["tenants.id"], name=op.f("fk_invitations_tenant_id_tenants"), ondelete="RESTRICT"
        ),
        sa.ForeignKeyConstraint(
            ["invited_by"], ["users.id"], name=op.f("fk_invitations_invited_by_users"), ondelete="SET NULL"
        ),
        sa.ForeignKeyConstraint(
            ["accepted_user_id"],
            ["users.id"],
            name=op.f("fk_invitations_accepted_user_id_users"),
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_invitations")),
        sa.UniqueConstraint("token_hash", name=op.f("uq_invitations_token_hash")),
    )
    op.create_index(op.f("ix_invitations_tenant_id"), "invitations", ["tenant_id"], unique=False)
    op.create_index(
        "uq_invitations_tenant_id_email_pending",
        "invitations",
        ["tenant_id", "email"],
        unique=True,
        postgresql_where=sa.text("status = 'pending'"),
    )

    # ── audit_logs ─────────────────────────────────────────────────────
    op.create_table(
        "audit_logs",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("actor_user_id", sa.Uuid(), nullable=True),
        sa.Column("actor_pool", _enum("audit_logs_actor_pool", "biz", "ops"), nullable=False),
        sa.Column("action", sa.String(length=64), nullable=False),
        sa.Column("target_type", sa.String(length=32), nullable=False),
        sa.Column("target_id", sa.String(length=64), nullable=True),
        sa.Column("detail", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("created_at", _timestamptz(), nullable=False),
        sa.ForeignKeyConstraint(
            ["tenant_id"], ["tenants.id"], name=op.f("fk_audit_logs_tenant_id_tenants"), ondelete="RESTRICT"
        ),
        sa.ForeignKeyConstraint(
            ["actor_user_id"],
            ["users.id"],
            name=op.f("fk_audit_logs_actor_user_id_users"),
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_audit_logs")),
    )
    op.create_index(op.f("ix_audit_logs_tenant_id"), "audit_logs", ["tenant_id"], unique=False)
    op.create_index(
        "ix_audit_logs_tenant_id_created_at",
        "audit_logs",
        ["tenant_id", sa.text("created_at DESC")],
        unique=False,
    )
    op.create_index("ix_audit_logs_action", "audit_logs", ["action"], unique=False)

    # ── model_profiles.is_default ──────────────────────────────────────
    op.add_column(
        "model_profiles",
        sa.Column("is_default", sa.Boolean(), server_default=sa.text("false"), nullable=False),
    )
    op.create_index(
        "uq_model_profiles_platform_default",
        "model_profiles",
        ["is_default"],
        unique=True,
        postgresql_where=sa.text("is_default AND scope = 'platform'"),
    )

    # ── paper_preset_versions ──────────────────────────────────────────
    op.create_table(
        "paper_preset_versions",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("key", sa.String(length=32), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("definition", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column(
            "status",
            _enum("paper_preset_versions_status", "draft", "published", "retired"),
            nullable=False,
        ),
        sa.Column("note", sa.Text(), nullable=True),
        sa.Column("created_by", sa.Uuid(), nullable=True),
        sa.Column("created_at", _timestamptz(), nullable=False),
        sa.Column("updated_at", _timestamptz(), nullable=False),
        sa.CheckConstraint("version >= 1", name=op.f("ck_paper_preset_versions_version_positive")),
        sa.ForeignKeyConstraint(
            ["tenant_id"],
            ["tenants.id"],
            name=op.f("fk_paper_preset_versions_tenant_id_tenants"),
            ondelete="RESTRICT",
        ),
        sa.ForeignKeyConstraint(
            ["created_by"],
            ["users.id"],
            name=op.f("fk_paper_preset_versions_created_by_users"),
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_paper_preset_versions")),
        sa.UniqueConstraint(
            "tenant_id", "key", "version", name=op.f("uq_paper_preset_versions_tenant_id_key_version")
        ),
    )
    op.create_index(
        op.f("ix_paper_preset_versions_tenant_id"), "paper_preset_versions", ["tenant_id"], unique=False
    )

    # ── tag_catalog 层级 ───────────────────────────────────────────────
    op.add_column("tag_catalog", sa.Column("parent_id", sa.Uuid(), nullable=True))
    op.add_column(
        "tag_catalog",
        sa.Column("sort_order", sa.Integer(), server_default=sa.text("0"), nullable=False),
    )
    op.add_column("tag_catalog", sa.Column("retired_at", _timestamptz(), nullable=True))
    op.create_foreign_key(
        op.f("fk_tag_catalog_parent_id_tag_catalog"),
        "tag_catalog",
        "tag_catalog",
        ["parent_id"],
        ["id"],
        ondelete="SET NULL",
    )

    # ── questions.adopted_from_id ──────────────────────────────────────
    op.add_column("questions", sa.Column("adopted_from_id", sa.Uuid(), nullable=True))
    op.create_foreign_key(
        op.f("fk_questions_adopted_from_id_questions"),
        "questions",
        "questions",
        ["adopted_from_id"],
        ["id"],
        ondelete="SET NULL",
    )
    op.create_index(
        "uq_questions_adopted_from_id",
        "questions",
        ["adopted_from_id"],
        unique=True,
        postgresql_where=sa.text("adopted_from_id IS NOT NULL"),
    )


def downgrade() -> None:
    op.drop_index("uq_questions_adopted_from_id", table_name="questions")
    op.drop_constraint(op.f("fk_questions_adopted_from_id_questions"), "questions", type_="foreignkey")
    op.drop_column("questions", "adopted_from_id")

    op.drop_constraint(op.f("fk_tag_catalog_parent_id_tag_catalog"), "tag_catalog", type_="foreignkey")
    op.drop_column("tag_catalog", "retired_at")
    op.drop_column("tag_catalog", "sort_order")
    op.drop_column("tag_catalog", "parent_id")

    op.drop_index(op.f("ix_paper_preset_versions_tenant_id"), table_name="paper_preset_versions")
    op.drop_table("paper_preset_versions")

    op.drop_index("uq_model_profiles_platform_default", table_name="model_profiles")
    op.drop_column("model_profiles", "is_default")

    op.drop_index("ix_audit_logs_action", table_name="audit_logs")
    op.drop_index("ix_audit_logs_tenant_id_created_at", table_name="audit_logs")
    op.drop_index(op.f("ix_audit_logs_tenant_id"), table_name="audit_logs")
    op.drop_table("audit_logs")

    op.drop_index("uq_invitations_tenant_id_email_pending", table_name="invitations")
    op.drop_index(op.f("ix_invitations_tenant_id"), table_name="invitations")
    op.drop_table("invitations")

    op.drop_index("ix_tenants_deleted_at", table_name="tenants")
    op.drop_column("tenants", "deleted_at")
