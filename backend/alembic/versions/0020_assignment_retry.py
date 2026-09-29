"""13c：作业交后重练 assignments.retry_* 与 practice_sessions.assignment_id

Revision ID: 0020
Revises: 0019
Create Date: 2026-09-29

``assignments``：``retry_enabled``（交卷且答案公布后能否重练，迁移前的作业一律 ``false``，新布置由代码置 ``true``）、
``retry_reveal``（``after_submit`` / ``after_due`` / ``after_published``，具名 CHECK）、
``retry_question_mode``（``original`` / ``swap``，具名 CHECK）。

``practice_sessions``：``assignment_id``（FK ``assignments.id`` ON DELETE SET NULL，自主练习为空）+ 索引；
``mode`` 的 CHECK 加取值 ``assignment_retry``（先摘旧再建，同 0017）。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0020"
down_revision: str | Sequence[str] | None = "0019"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_MODE_CHECK = "ck_practice_sessions_practice_sessions_mode"


def upgrade() -> None:
    op.add_column(
        "assignments",
        sa.Column("retry_enabled", sa.Boolean(), server_default=sa.text("false"), nullable=False),
    )
    op.add_column(
        "assignments",
        sa.Column(
            "retry_reveal",
            sa.Enum(
                "after_submit",
                "after_due",
                "after_published",
                name="assignments_retry_reveal",
                native_enum=False,
                create_constraint=True,
                length=32,
            ),
            server_default="after_published",
            nullable=False,
        ),
    )
    op.add_column(
        "assignments",
        sa.Column(
            "retry_question_mode",
            sa.Enum(
                "original",
                "swap",
                name="assignments_retry_question_mode",
                native_enum=False,
                create_constraint=True,
                length=32,
            ),
            server_default="original",
            nullable=False,
        ),
    )
    op.add_column("practice_sessions", sa.Column("assignment_id", sa.Uuid(), nullable=True))
    op.create_foreign_key(
        op.f("fk_practice_sessions_assignment_id_assignments"),
        "practice_sessions",
        "assignments",
        ["assignment_id"],
        ["id"],
        ondelete="SET NULL",
    )
    op.create_index(
        "ix_practice_sessions_student_id_assignment_id_started_at",
        "practice_sessions",
        ["student_id", "assignment_id", "started_at"],
    )
    op.drop_constraint(op.f(_MODE_CHECK), "practice_sessions", type_="check")
    op.create_check_constraint(
        op.f(_MODE_CHECK),
        "practice_sessions",
        "mode IN ('by_tag', 'by_mistake', 'random', 'assignment_retry')",
    )


def downgrade() -> None:
    op.execute("DELETE FROM practice_sessions WHERE mode = 'assignment_retry'")
    op.drop_constraint(op.f(_MODE_CHECK), "practice_sessions", type_="check")
    op.create_check_constraint(
        op.f(_MODE_CHECK), "practice_sessions", "mode IN ('by_tag', 'by_mistake', 'random')"
    )
    op.drop_index("ix_practice_sessions_student_id_assignment_id_started_at", table_name="practice_sessions")
    op.drop_constraint(
        op.f("fk_practice_sessions_assignment_id_assignments"), "practice_sessions", type_="foreignkey"
    )
    op.drop_column("practice_sessions", "assignment_id")
    op.drop_constraint(op.f("ck_assignments_assignments_retry_question_mode"), "assignments", type_="check")
    op.drop_column("assignments", "retry_question_mode")
    op.drop_constraint(op.f("ck_assignments_assignments_retry_reveal"), "assignments", type_="check")
    op.drop_column("assignments", "retry_reveal")
    op.drop_column("assignments", "retry_enabled")
