"""10e: document_images + material_assets + question_regions.part

Revision ID: 0011
Revises: 0010
Create Date: 2026-09-27

docs/rebuild/10e §2.1（决策 31~35）：

1. ``question_regions.part``：``question`` / ``answer``。已有的行全部是题面框（10d 的答案区不落库），加列时用
   临时的 ``server_default='question'`` 让它们原地成为 ``question``，随后立刻去掉这个默认值——全库不留
   ``server_default``（``tests/unit/test_timestamp_columns.py::test_no_column_has_server_default``）。唯一约束
   由 ``(question_id, page_number)`` 改为 ``(question_id, page_number, part)``：同一页上一题可以各有一段题面框
   与答案区。
2. ``material_assets``：共用材料的图（组卷时随材料组印一次，不复制到每道小题）。
3. ``document_images``：待绑定图片——路径 A 判成空档、不自动归属的图；``(document_id, page_number, image_key)``
   唯一，教师的决定（``bound``/``ignored``）重新识别不重置。

VARCHAR + 具名 CHECK（``db/types.py::enum_col``，不用原生 ENUM）；租户外键 ``RESTRICT``。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision: str = "0011"
down_revision: str | Sequence[str] | None = "0010"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # ── 1. question_regions.part ──────────────────────────────────────────
    op.add_column(
        "question_regions",
        sa.Column(
            "part",
            sa.Enum(
                "question",
                "answer",
                name="question_regions_part",
                native_enum=False,
                create_constraint=True,
                length=16,
            ),
            server_default="question",
            nullable=False,
        ),
    )
    op.alter_column("question_regions", "part", server_default=None)
    op.drop_constraint(
        op.f("uq_question_regions_question_id_page_number"), "question_regions", type_="unique"
    )
    op.create_unique_constraint(
        op.f("uq_question_regions_question_id_page_number_part"),
        "question_regions",
        ["question_id", "page_number", "part"],
    )

    # ── 2. material_assets ────────────────────────────────────────────────
    op.create_table(
        "material_assets",
        sa.Column("material_id", sa.Uuid(), nullable=False),
        sa.Column("page_id", sa.Uuid(), nullable=True),
        sa.Column("page_number", sa.Integer(), nullable=False),
        sa.Column("bbox", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("storage_key", sa.Text(), nullable=False),
        sa.Column(
            "source",
            sa.Enum(
                "pdf_xobject",
                "rendered_crop",
                name="material_assets_source",
                native_enum=False,
                create_constraint=True,
                length=32,
            ),
            nullable=False,
        ),
        sa.Column("native_width", sa.Integer(), nullable=True),
        sa.Column("native_height", sa.Integer(), nullable=True),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.ForeignKeyConstraint(
            ["material_id"],
            ["question_materials.id"],
            name=op.f("fk_material_assets_material_id_question_materials"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["page_id"], ["pages.id"], name=op.f("fk_material_assets_page_id_pages"), ondelete="SET NULL"
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id"],
            ["tenants.id"],
            name=op.f("fk_material_assets_tenant_id_tenants"),
            ondelete="RESTRICT",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_material_assets")),
    )
    op.create_index("ix_material_assets_material_id", "material_assets", ["material_id"], unique=False)
    op.create_index(op.f("ix_material_assets_tenant_id"), "material_assets", ["tenant_id"], unique=False)

    # ── 3. document_images ────────────────────────────────────────────────
    op.create_table(
        "document_images",
        sa.Column("document_id", sa.Uuid(), nullable=False),
        sa.Column("page_id", sa.Uuid(), nullable=True),
        sa.Column("page_number", sa.Integer(), nullable=False),
        sa.Column("image_key", sa.Text(), nullable=False),
        sa.Column("bbox", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("native_width", sa.Integer(), nullable=True),
        sa.Column("native_height", sa.Integer(), nullable=True),
        sa.Column(
            "reason",
            sa.Enum(
                "after_answer",
                "cued_next_stem",
                "section_leading",
                name="document_images_reason",
                native_enum=False,
                create_constraint=True,
                length=16,
            ),
            nullable=False,
        ),
        sa.Column("candidates", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column(
            "status",
            sa.Enum(
                "pending",
                "bound",
                "ignored",
                name="document_images_status",
                native_enum=False,
                create_constraint=True,
                length=16,
            ),
            nullable=False,
        ),
        sa.Column("bound_question_id", sa.Uuid(), nullable=True),
        sa.Column("bound_material_id", sa.Uuid(), nullable=True),
        sa.Column("bound_asset_id", sa.Uuid(), nullable=True),
        sa.Column("decided_by", sa.Uuid(), nullable=True),
        sa.Column("decided_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(
            ["bound_material_id"],
            ["question_materials.id"],
            name=op.f("fk_document_images_bound_material_id_question_materials"),
            ondelete="SET NULL",
        ),
        sa.ForeignKeyConstraint(
            ["bound_question_id"],
            ["questions.id"],
            name=op.f("fk_document_images_bound_question_id_questions"),
            ondelete="SET NULL",
        ),
        sa.ForeignKeyConstraint(
            ["decided_by"],
            ["users.id"],
            name=op.f("fk_document_images_decided_by_users"),
            ondelete="SET NULL",
        ),
        sa.ForeignKeyConstraint(
            ["document_id"],
            ["documents.id"],
            name=op.f("fk_document_images_document_id_documents"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["page_id"], ["pages.id"], name=op.f("fk_document_images_page_id_pages"), ondelete="SET NULL"
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id"],
            ["tenants.id"],
            name=op.f("fk_document_images_tenant_id_tenants"),
            ondelete="RESTRICT",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_document_images")),
        sa.UniqueConstraint(
            "document_id",
            "page_number",
            "image_key",
            name=op.f("uq_document_images_document_id_page_number_image_key"),
        ),
    )
    op.create_index(
        "ix_document_images_bound_material_id", "document_images", ["bound_material_id"], unique=False
    )
    op.create_index(
        "ix_document_images_bound_question_id", "document_images", ["bound_question_id"], unique=False
    )
    op.create_index(op.f("ix_document_images_tenant_id"), "document_images", ["tenant_id"], unique=False)


def downgrade() -> None:
    op.drop_index(op.f("ix_document_images_tenant_id"), table_name="document_images")
    op.drop_index("ix_document_images_bound_question_id", table_name="document_images")
    op.drop_index("ix_document_images_bound_material_id", table_name="document_images")
    op.drop_table("document_images")

    op.drop_index(op.f("ix_material_assets_tenant_id"), table_name="material_assets")
    op.drop_index("ix_material_assets_material_id", table_name="material_assets")
    op.drop_table("material_assets")

    # 答案区行在旧约束 (question_id, page_number) 下会和同页的题面框撞车——回滚即删掉它们（10e 回滚条款：
    # 「question_regions 中 part = answer 的行可整体删除，审核台退回读变体载荷」）。
    op.execute("DELETE FROM question_regions WHERE part = 'answer'")
    op.drop_constraint(
        op.f("uq_question_regions_question_id_page_number_part"), "question_regions", type_="unique"
    )
    op.create_unique_constraint(
        op.f("uq_question_regions_question_id_page_number"),
        "question_regions",
        ["question_id", "page_number"],
    )
    op.drop_constraint(op.f("ck_question_regions_question_regions_part"), "question_regions", type_="check")
    op.drop_column("question_regions", "part")
