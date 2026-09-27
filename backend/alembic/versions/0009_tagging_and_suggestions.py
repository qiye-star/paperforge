"""10d phase 4: tagging purpose, question_tags.source, tag suggestions, section subject review flag

Revision ID: 0009
Revises: 0008
Create Date: 2026-09-26

docs/rebuild/10d §四（决策 27/28/30）：识题之后单独一次纯文本「标签分类」调用——

1. ``usage_records.purpose`` 的 CHECK 增加 ``tagging``（写法同 ``0004`` 增加 ``connection_test``）。
2. ``question_tags.source``：``ai``（分类调用直接挂上）/ ``manual``（教师挂的）。已有的配对都是教师挂的，
   加列时临时 ``server_default='manual'`` 回填，随后去掉默认值（全库不留 server_default）。
3. ``question_tag_suggestions``：置信度不够、只作「AI 建议」的候选标签，``(question_id, name)`` 唯一。
4. ``document_sections.subject_needs_review``：模型判出的学科与路径 A 候选不一致，节标题上提示「学科待确认」。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0009"
down_revision: str | Sequence[str] | None = "0008"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_PURPOSES_BEFORE = (
    "'page_extraction', 'variation_generation', 'variation_review', 'submission_grading', 'connection_test'"
)


def upgrade() -> None:
    op.execute("ALTER TABLE usage_records DROP CONSTRAINT ck_usage_records_usage_records_purpose")
    op.execute(
        "ALTER TABLE usage_records ADD CONSTRAINT ck_usage_records_usage_records_purpose "
        "CHECK (purpose IN ('page_extraction', 'variation_generation', 'variation_review', "
        "'submission_grading', 'connection_test', 'tagging'))"
    )

    op.add_column(
        "question_tags",
        sa.Column(
            "source",
            sa.Enum("manual", "ai", name="question_tags_source", native_enum=False, create_constraint=True, length=16),
            server_default="manual",
            nullable=False,
        ),
    )
    op.alter_column("question_tags", "source", server_default=None)

    op.create_table(
        "question_tag_suggestions",
        sa.Column("question_id", sa.Uuid(), nullable=False),
        sa.Column("name", sa.Text(), nullable=False),
        sa.Column("confidence", sa.Float(), nullable=False),
        sa.Column("reason", sa.Text(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.ForeignKeyConstraint(
            ["question_id"],
            ["questions.id"],
            name=op.f("fk_question_tag_suggestions_question_id_questions"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id"],
            ["tenants.id"],
            name=op.f("fk_question_tag_suggestions_tenant_id_tenants"),
            ondelete="RESTRICT",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_question_tag_suggestions")),
        sa.UniqueConstraint("question_id", "name", name=op.f("uq_question_tag_suggestions_question_id_name")),
    )
    op.create_index(
        op.f("ix_question_tag_suggestions_tenant_id"), "question_tag_suggestions", ["tenant_id"], unique=False
    )

    op.add_column(
        "document_sections",
        sa.Column("subject_needs_review", sa.Boolean(), server_default=sa.false(), nullable=False),
    )
    op.alter_column("document_sections", "subject_needs_review", server_default=None)


def downgrade() -> None:
    op.drop_column("document_sections", "subject_needs_review")
    op.drop_index(op.f("ix_question_tag_suggestions_tenant_id"), table_name="question_tag_suggestions")
    op.drop_table("question_tag_suggestions")
    op.drop_constraint(op.f("ck_question_tags_question_tags_source"), "question_tags", type_="check")
    op.drop_column("question_tags", "source")

    op.execute("ALTER TABLE usage_records DROP CONSTRAINT ck_usage_records_usage_records_purpose")
    op.execute("DELETE FROM usage_records WHERE purpose = 'tagging'")
    op.execute(
        "ALTER TABLE usage_records ADD CONSTRAINT ck_usage_records_usage_records_purpose "
        f"CHECK (purpose IN ({_PURPOSES_BEFORE}))"
    )
