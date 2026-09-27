"""10f: documents.name_key（同名拦截）

Revision ID: 0012
Revises: 0011
Create Date: 2026-09-27

docs/rebuild/10f §2.1（决策 40）：注册文档时按文件名拦「该文档已上传」。``name_key`` 是比对用的键
（``jianti_domains.ingestion.document_dedup.document_name_key``）；存量行在这里按同一套规则的**冻结副本**
就地回填（迁移不 import 业务代码——以后那边改了规则，这条迁移的行为也不能跟着变），然后改 NOT NULL。

索引 ``(tenant_id, name_key)`` **不唯一**：教师点「仍然上传」后同名文档可以并存。
"""

import re
import unicodedata
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0012"
down_revision: str | Sequence[str] | None = "0011"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_PDF_SUFFIX = re.compile(r"\.pdf$", re.IGNORECASE)
_SPACES = re.compile(r"\s+")


def _name_key(name: str) -> str:
    """``document_name_key`` 在 2026-09-27 的冻结副本。"""
    folded = unicodedata.normalize("NFKC", name).strip()
    folded = _PDF_SUFFIX.sub("", folded).strip()
    return _SPACES.sub(" ", folded).casefold()


def upgrade() -> None:
    op.add_column("documents", sa.Column("name_key", sa.Text(), nullable=True))
    bind = op.get_bind()
    rows = bind.execute(sa.text("SELECT id, name FROM documents")).all()
    if rows:
        bind.execute(
            sa.text("UPDATE documents SET name_key = :name_key WHERE id = :id"),
            [{"id": row.id, "name_key": _name_key(row.name)} for row in rows],
        )
    op.alter_column("documents", "name_key", nullable=False)
    op.create_index("ix_documents_tenant_id_name_key", "documents", ["tenant_id", "name_key"], unique=False)


def downgrade() -> None:
    op.drop_index("ix_documents_tenant_id_name_key", table_name="documents")
    op.drop_column("documents", "name_key")
