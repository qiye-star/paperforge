"""终审 C1：原卷去重按上传者——``ix_documents_tenant_id_checksum`` 加入 ``created_by``

Revision ID: 0022
Revises: 0021
Create Date: 2026-09-30

决策 E5 让原卷成为上传者的私人工作区（别的老师 404），去重若仍按「租户 + checksum」唯一，同校第二位老师传同一份
PDF 就会拿到第一位老师的文档 id、然后处处 404。唯一性收窄成 ``tenant_id + created_by + checksum``（仍只覆盖
``status <> 'failed'``）。``created_by`` 为空（上传者账号已删）的行按 NULL 互不相等不参与唯一性——不用
``NULLS NOT DISTINCT``：它对全部列生效，会让 ``checksum`` 为空的行（系统建的文档）之间互相冲突。

降级：恢复旧的「租户 + checksum」唯一——若库里已经有两位老师各自上传的同一份 PDF，降级会因重复键失败，需要先人工
处理这些行（这是预期行为，不静默删数据）。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0022"
down_revision: str | Sequence[str] | None = "0021"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_INDEX = "ix_documents_tenant_id_checksum"
_WHERE = sa.text("status <> 'failed'")


def upgrade() -> None:
    op.drop_index(_INDEX, table_name="documents", postgresql_where=_WHERE)
    op.create_index(
        _INDEX,
        "documents",
        ["tenant_id", "created_by", "checksum"],
        unique=True,
        postgresql_where=_WHERE,
    )


def downgrade() -> None:
    op.drop_index(_INDEX, table_name="documents", postgresql_where=_WHERE)
    op.create_index(_INDEX, "documents", ["tenant_id", "checksum"], unique=True, postgresql_where=_WHERE)
