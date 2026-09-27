"""10f: documents.page_fingerprints（整卷内容查重）

Revision ID: 0013
Revises: 0012
Create Date: 2026-09-27

docs/rebuild/10f §3.1（决策 41）：第一次入队时按页码顺序存下逐页文字指纹（没有可比文字的页为 ``null``），
后来的副本入队时拿它比对。可空：10f 之前的文档由 ``jianti-admin backfill-fingerprints`` 补算。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision: str = "0013"
down_revision: str | Sequence[str] | None = "0012"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "documents",
        sa.Column("page_fingerprints", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("documents", "page_fingerprints")
