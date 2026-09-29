"""13 追加需求：学生凭作业码领作业 assignments.join_code_enabled

Revision ID: 0019
Revises: 0018
Create Date: 2026-09-29

``join_code_enabled`` BOOLEAN NOT NULL：学生能否凭 8 位作业码自己领这份作业（只拿这一份，不进班级），
教师可随时关。迁移前已有的作业一律 ``false``（不追溯打开）；新布置的作业由代码显式置 ``true``。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0019"
down_revision: str | Sequence[str] | None = "0018"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "assignments",
        sa.Column("join_code_enabled", sa.Boolean(), server_default=sa.text("false"), nullable=False),
    )


def downgrade() -> None:
    op.drop_column("assignments", "join_code_enabled")
