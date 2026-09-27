"""10d phase 3: question_materials + questions.material_id / material_order

Revision ID: 0010
Revises: 0009
Create Date: 2026-09-26

docs/rebuild/10d §三（决策 26）：「阅读材料 + 多个小题」用独立的 ``question_materials`` 表，小题仍是普通
题目，``questions.material_id`` 指向材料（``ON DELETE SET NULL``：拆开材料不影响小题）、
``material_order`` 记在材料内的顺序。新表、两列都可空，不需要回填。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision: str = "0010"
down_revision: str | Sequence[str] | None = "0009"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "question_materials",
        sa.Column("document_id", sa.Uuid(), nullable=False),
        sa.Column("section_id", sa.Uuid(), nullable=False),
        sa.Column("ordinal", sa.Integer(), nullable=False),
        sa.Column("content", sa.Text(), nullable=False),
        sa.Column("page_number", sa.Integer(), nullable=False),
        sa.Column("regions", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column(
            "origin",
            sa.Enum(
                "leading",
                "instruction",
                "between",
                "manual",
                name="question_materials_origin",
                native_enum=False,
                create_constraint=True,
                length=16,
            ),
            nullable=False,
        ),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(
            ["document_id"],
            ["documents.id"],
            name=op.f("fk_question_materials_document_id_documents"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["section_id"],
            ["document_sections.id"],
            name=op.f("fk_question_materials_section_id_document_sections"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id"],
            ["tenants.id"],
            name=op.f("fk_question_materials_tenant_id_tenants"),
            ondelete="RESTRICT",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_question_materials")),
    )
    op.create_index("ix_question_materials_document_id", "question_materials", ["document_id"], unique=False)
    op.create_index(op.f("ix_question_materials_tenant_id"), "question_materials", ["tenant_id"], unique=False)

    op.add_column("questions", sa.Column("material_id", sa.Uuid(), nullable=True))
    op.add_column("questions", sa.Column("material_order", sa.Integer(), nullable=True))
    op.create_foreign_key(
        op.f("fk_questions_material_id_question_materials"),
        "questions",
        "question_materials",
        ["material_id"],
        ["id"],
        ondelete="SET NULL",
    )
    op.create_index("ix_questions_material_id", "questions", ["material_id"], unique=False)


def downgrade() -> None:
    op.drop_index("ix_questions_material_id", table_name="questions")
    op.drop_constraint(op.f("fk_questions_material_id_question_materials"), "questions", type_="foreignkey")
    op.drop_column("questions", "material_order")
    op.drop_column("questions", "material_id")
    op.drop_index(op.f("ix_question_materials_tenant_id"), table_name="question_materials")
    op.drop_index("ix_question_materials_document_id", table_name="question_materials")
    op.drop_table("question_materials")
