"""11: variation_runs.diagram_mode + created_by

Revision ID: 0015
Revises: 0014
Create Date: 2026-09-27

docs/rebuild/11（教师端·题库与变式）第一次触碰 ``variation_runs``——04 阶段建表时这两列还不存在：

1. ``diagram_mode``：生成请求里题图 DSL 的生成策略参数（``auto``/``never``，§2.1），此前无处存放。
   VARCHAR(16) + 具名 CHECK（``db/types.py::enum_col``，不用原生 ENUM）；加列时临时
   ``server_default='auto'`` 让存量行（本阶段之前不可能有行，但迁移是历史快照不假设空表）原地
   补齐，随即去掉——全库不留 ``server_default``。
2. ``created_by``：发起这次生成的教师，``users.id`` ON DELETE SET NULL——用量归属与合成文档
   （采用候选题时新建的 ``documents`` 行）的创建者都需要知道是谁发起的；教师账号被删除时只置空，
   运行记录本身保留（与 ``CreatedByMixin`` 在别处的既定语义一致，如 ``questions.created_by``）。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0015"
down_revision: str | Sequence[str] | None = "0014"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # ── 1. variation_runs.diagram_mode ──────────────────────────────────────
    op.add_column(
        "variation_runs",
        sa.Column(
            "diagram_mode",
            sa.Enum(
                "auto",
                "never",
                name="variation_runs_diagram_mode",
                native_enum=False,
                create_constraint=True,
                length=16,
            ),
            server_default="auto",
            nullable=False,
        ),
    )
    op.alter_column("variation_runs", "diagram_mode", server_default=None)

    # ── 2. variation_runs.created_by ────────────────────────────────────────
    op.add_column("variation_runs", sa.Column("created_by", sa.Uuid(), nullable=True))
    op.create_foreign_key(
        op.f("fk_variation_runs_created_by_users"),
        "variation_runs",
        "users",
        ["created_by"],
        ["id"],
        ondelete="SET NULL",
    )


def downgrade() -> None:
    op.drop_constraint(op.f("fk_variation_runs_created_by_users"), "variation_runs", type_="foreignkey")
    op.drop_column("variation_runs", "created_by")

    op.drop_constraint(
        op.f("ck_variation_runs_variation_runs_diagram_mode"), "variation_runs", type_="check"
    )
    op.drop_column("variation_runs", "diagram_mode")
