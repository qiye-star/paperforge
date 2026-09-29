"""13 追加需求：评语模板 comment_templates

Revision ID: 0018
Revises: 0017
Create Date: 2026-09-29

教师批改时一键插入的常用评语（``jianti_domains.teaching.comment_templates``）。新表，不动既有表：

- ``owner_id`` → ``users.id`` ON DELETE CASCADE：模板只属于建它的教师本人，账号删了模板随之删除。
- ``kind``：``question``（逐题评语）/ ``submission``（整份提交的总评），VARCHAR + 具名 CHECK
  ``ck_comment_templates_comment_templates_kind``（不用原生 ENUM）。
- ``text`` VARCHAR(200)：存规范化之后的文字；唯一约束 ``uq_comment_templates_owner_id_kind_text`` 兜重名。
- 索引 ``ix_comment_templates_tenant_id_owner_id_kind_position``：列表按本人、类别、位置排序。

内置预设是代码里的常量，不落库；这里没有数据迁移。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0018"
down_revision: str | Sequence[str] | None = "0017"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "comment_templates",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("owner_id", sa.Uuid(), nullable=False),
        sa.Column(
            "kind",
            sa.Enum(
                "question",
                "submission",
                name="comment_templates_kind",
                native_enum=False,
                create_constraint=True,
                length=32,
            ),
            nullable=False,
        ),
        sa.Column("text", sa.String(length=200), nullable=False),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(
            ["owner_id"],
            ["users.id"],
            name=op.f("fk_comment_templates_owner_id_users"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id"],
            ["tenants.id"],
            name=op.f("fk_comment_templates_tenant_id_tenants"),
            ondelete="RESTRICT",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_comment_templates")),
        sa.UniqueConstraint("owner_id", "kind", "text", name=op.f("uq_comment_templates_owner_id_kind_text")),
    )
    op.create_index(op.f("ix_comment_templates_tenant_id"), "comment_templates", ["tenant_id"], unique=False)
    op.create_index(
        "ix_comment_templates_tenant_id_owner_id_kind_position",
        "comment_templates",
        ["tenant_id", "owner_id", "kind", "position"],
        unique=False,
    )


def downgrade() -> None:
    op.drop_index("ix_comment_templates_tenant_id_owner_id_kind_position", table_name="comment_templates")
    op.drop_index(op.f("ix_comment_templates_tenant_id"), table_name="comment_templates")
    op.drop_table("comment_templates")
