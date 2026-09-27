"""question_regions.source: auto_text / auto_vision / manual

Revision ID: 0008
Revises: 0007
Create Date: 2026-09-26

docs/rebuild/10d §1.2（决策 29）：识题管道开始按路径 A 的题目位置自动生成框线，需要区分
「管道生成的框」（重新识别时可替换）与「教师画或拖过的框」（永不覆盖）。

已有的行全部是教师通过 ``PUT /questions/{id}/regions`` 写入的，加列时用临时的
``server_default='manual'`` 让它们原地成为 ``manual``，随后立刻去掉这个默认值——全库不留
``server_default``（``tests/unit/test_timestamp_columns.py::test_no_column_has_server_default``，
默认值统一由应用层写入）。VARCHAR + 具名 CHECK，与其余枚举列同一写法（``db/types.py::enum_col``，
不用原生 ENUM）。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0008"
down_revision: str | Sequence[str] | None = "0007"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "question_regions",
        sa.Column(
            "source",
            sa.Enum(
                "auto_text",
                "auto_vision",
                "manual",
                name="question_regions_source",
                native_enum=False,
                create_constraint=True,
                length=16,
            ),
            server_default="manual",
            nullable=False,
        ),
    )
    op.alter_column("question_regions", "source", server_default=None)


def downgrade() -> None:
    op.drop_constraint(op.f("ck_question_regions_question_regions_source"), "question_regions", type_="check")
    op.drop_column("question_regions", "source")
