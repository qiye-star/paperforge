"""10f: question_merge_groups + questions.fingerprint / merge_opt_out / merge_group_id

Revision ID: 0014
Revises: 0013
Create Date: 2026-09-27

docs/rebuild/10f §4.2（决策 42）：同一道题可以随多份文档各自入库，题库里只显示主版本一张卡。

- ``question_merge_groups``：同一道题的几份，``(tenant_id, owner_id, fingerprint)`` 唯一；``main_question_id`` 对
  ``questions`` 是 RESTRICT——删主版本之前应用必须先换好主版本，数据库兜底。
- ``questions.fingerprint``：进入题库时算好的题目指纹（之后改题不重算）；``merge_opt_out``：教师拆开过，
  不再自动合并（建列时带临时 ``server_default false`` 让存量行原地成为 false，随即去掉——全库不留
  ``server_default``）；``merge_group_id``：所在的组，组被删时 SET NULL。

存量题目的指纹与分组由 ``jianti-admin backfill-merge`` 补，这里不回填。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0014"
down_revision: str | Sequence[str] | None = "0013"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "question_merge_groups",
        sa.Column("owner_id", sa.Uuid(), nullable=False),
        sa.Column("fingerprint", sa.String(length=64), nullable=False),
        sa.Column("main_question_id", sa.Uuid(), nullable=False),
        sa.Column("main_pinned", sa.Boolean(), nullable=False),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(
            ["main_question_id"],
            ["questions.id"],
            name=op.f("fk_question_merge_groups_main_question_id_questions"),
            ondelete="RESTRICT",
        ),
        sa.ForeignKeyConstraint(
            ["owner_id"],
            ["users.id"],
            name=op.f("fk_question_merge_groups_owner_id_users"),
            ondelete="RESTRICT",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id"],
            ["tenants.id"],
            name=op.f("fk_question_merge_groups_tenant_id_tenants"),
            ondelete="RESTRICT",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_question_merge_groups")),
        sa.UniqueConstraint(
            "tenant_id",
            "owner_id",
            "fingerprint",
            name=op.f("uq_question_merge_groups_tenant_id_owner_id_fingerprint"),
        ),
    )
    op.create_index(
        "ix_question_merge_groups_main_question_id", "question_merge_groups", ["main_question_id"], unique=False
    )
    op.create_index(
        op.f("ix_question_merge_groups_tenant_id"), "question_merge_groups", ["tenant_id"], unique=False
    )

    op.add_column("questions", sa.Column("fingerprint", sa.String(length=64), nullable=True))
    op.add_column(
        "questions",
        sa.Column("merge_opt_out", sa.Boolean(), server_default=sa.false(), nullable=False),
    )
    op.alter_column("questions", "merge_opt_out", server_default=None)
    op.add_column("questions", sa.Column("merge_group_id", sa.Uuid(), nullable=True))
    op.create_foreign_key(
        op.f("fk_questions_merge_group_id_question_merge_groups"),
        "questions",
        "question_merge_groups",
        ["merge_group_id"],
        ["id"],
        ondelete="SET NULL",
    )
    op.create_index("ix_questions_tenant_id_fingerprint", "questions", ["tenant_id", "fingerprint"], unique=False)
    op.create_index("ix_questions_merge_group_id", "questions", ["merge_group_id"], unique=False)


def downgrade() -> None:
    op.drop_index("ix_questions_merge_group_id", table_name="questions")
    op.drop_index("ix_questions_tenant_id_fingerprint", table_name="questions")
    op.drop_constraint(
        op.f("fk_questions_merge_group_id_question_merge_groups"), "questions", type_="foreignkey"
    )
    op.drop_column("questions", "merge_group_id")
    op.drop_column("questions", "merge_opt_out")
    op.drop_column("questions", "fingerprint")
    op.drop_index(op.f("ix_question_merge_groups_tenant_id"), table_name="question_merge_groups")
    op.drop_index("ix_question_merge_groups_main_question_id", table_name="question_merge_groups")
    op.drop_table("question_merge_groups")
