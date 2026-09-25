"""stage 10 documents: tenant+checksum index, answer_imports.source_document_id

Revision ID: 0007
Revises: 0006
Create Date: 2026-09-25

docs/rebuild/10 §1.4 —— 阶段 10 需要的**全部** schema 改动就这两条，其余（分节、
资产角色、variant 的 field_diff）都已经在更早的迁移里落地了。

1. ``documents(tenant_id, checksum)`` **部分唯一**索引
   （``WHERE status <> 'failed'``）。``POST /documents`` 的去重查询谓词
   （``jianti_domains.ingestion.document_dedup`` 的 ``tenant_id + checksum +
   status != 'failed'``）此前没有索引支撑，是一次全表扫描；文档越攒越多时它是上传路径上
   唯一一条随库存线性变慢的查询。**它同时是那道"先查再插"竞态的结构性修复**：T2 起的上传
   工作台按文件级并发上传，同一批次里两份内容相同的 PDF 会并发 ``POST /documents``，
   两边都在查重时读到"不存在"，双双走到 INSERT，长出两份重复文档、重复题目——正是去重
   要防的事。唯一约束让数据库本身充当原子的"检查并占坑"，并发里的后到者必然撞上它。
   ``WHERE status <> 'failed'`` 是必需的：``failed`` 是一次坏掉的尝试，同一份 PDF 重传
   时必须能建新行（``document_dedup`` 模块文档字符串「为什么 failed 要重新建行」），
   谓词把已失败的行排除在唯一性之外，正是那条业务规则的数据库侧实现。
2. ``answer_imports.source_document_id``（UUID，可空，FK → ``documents.id``
   ``ON DELETE SET NULL`` + 支撑索引）。答案卷作为它自己独立的 ``Document`` 上传，这一列
   把它关联回本批导入；``SET NULL`` 而不是 ``CASCADE``，因为删掉那份"答案卷文档"不该连带
   删掉这次导入的记录本身。

两条都在 ``models/ingestion.py`` 里手写同步（本仓库约定：模型与迁移一起改，autogenerate
只用来核对漂移，不产出这两条）。触发器/函数/视图不在这里碰——本次没有它们的事。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0007"
down_revision: str | Sequence[str] | None = "0006"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_index(
        "ix_documents_tenant_id_checksum",
        "documents",
        ["tenant_id", "checksum"],
        unique=True,
        postgresql_where=sa.text("status <> 'failed'"),
    )

    op.add_column("answer_imports", sa.Column("source_document_id", sa.Uuid(), nullable=True))
    op.create_foreign_key(
        op.f("fk_answer_imports_source_document_id_documents"),
        "answer_imports",
        "documents",
        ["source_document_id"],
        ["id"],
        ondelete="SET NULL",
    )
    op.create_index("ix_answer_imports_source_document_id", "answer_imports", ["source_document_id"])


def downgrade() -> None:
    op.drop_index("ix_answer_imports_source_document_id", table_name="answer_imports")
    op.drop_constraint(
        op.f("fk_answer_imports_source_document_id_documents"), "answer_imports", type_="foreignkey"
    )
    op.drop_column("answer_imports", "source_document_id")

    op.drop_index(
        "ix_documents_tenant_id_checksum",
        table_name="documents",
        postgresql_where=sa.text("status <> 'failed'"),
    )
