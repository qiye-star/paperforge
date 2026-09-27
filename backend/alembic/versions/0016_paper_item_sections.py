"""12: paper_items.section_id + 位置唯一约束

Revision ID: 0016
Revises: 0015
Create Date: 2026-09-28

docs/plan/12（教师端·组卷与打印）R2/R3：

1. ``paper_items.section_id``：题目所属的板块 id（``paper_settings.sections[*].id``）。此前
   板块归属没有任何存储位置——``settings`` 只在旧系统里同时存过一份，新系统刻意不重复存
   （R2：顺序/分值/板块只存这张表）。加列时临时 ``server_default='main'`` 让存量行（本阶段
   之前不可能有行，但迁移是历史快照不假设空表）原地补齐，随即去掉——全库不留 ``server_default``。
2. 把 ``ix_paper_items_paper_id_position`` 换成唯一约束 ``uq_paper_items_paper_id_position``：
   保存试卷是整表替换（先删后插或整体 upsert），唯一约束能在并发写入时兜住乱序/重复的
   ``position``，普通索引做不到这一点。唯一约束自带索引，不需要再单独建一条。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0016"
down_revision: str | Sequence[str] | None = "0015"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "paper_items",
        sa.Column("section_id", sa.String(length=40), nullable=False, server_default="main"),
    )
    op.alter_column("paper_items", "section_id", server_default=None)
    op.drop_index("ix_paper_items_paper_id_position", table_name="paper_items")
    op.create_unique_constraint(
        "uq_paper_items_paper_id_position", "paper_items", ["paper_id", "position"]
    )


def downgrade() -> None:
    op.drop_constraint("uq_paper_items_paper_id_position", "paper_items", type_="unique")
    op.create_index("ix_paper_items_paper_id_position", "paper_items", ["paper_id", "position"])
    op.drop_column("paper_items", "section_id")
