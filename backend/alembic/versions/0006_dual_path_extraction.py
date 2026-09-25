"""dual-path extraction: page image hypotheses, document text-parse result

Revision ID: 0006
Revises: 0005
Create Date: 2026-09-24

docs/rebuild/08b：双路解析与交叉校验。两个新列都是路径 A（浏览器端确定性 PDF 解析）
产出的中间数据的落脚点，均可空——``NULL`` 就意味着这份文档/这一页没有可用的路径 A
结果，管道据此自动降级为 ``vision_single``（与 08 阶段现状完全一致，见
``jianti_domains.ingestion.degrade``）。

- ``pages.image_hypotheses``：路径 A 在这一页做的图片选项几何归组假设（08b 文档
  §4.4），随文字层一起在确认页面上传时写入（``POST /documents/{id}/pages``）——与
  ``pages.text_layer``（04 阶段已建）同源、同时机，但语义不同：``text_layer`` 是
  ``getTextContent()`` 的原始结果，这里是对图片的几何分组假设，两者故意分成两列而不是
  合并进 ``text_layer`` 的 JSON 形状，保持每一列的名字精确对应其内容。
- ``documents.text_parse_result``：路径 A 对整份文档的完整解析结果（``ParseResult``
  序列化后的 JSON——sections + questions + images），在教师点击"开始识别"时随
  ``POST /documents/{id}/queue`` 一起提交，早于视觉调用发起。识题服务读取这一列
  构造 ``ExtractionContext.text_parse_result``，供 ``crossvalidate.compare_question()``
  逐题比对；这一列为 ``NULL`` 时管道行为与 08 阶段单路视觉完全一致，这正是 08b 文档
  "回退方案"的字面实现（停止在前端填充这个字段，系统即退回纯视觉，不需要改任何代码）。

两列都用 ``sa.JSON().with_variant(postgresql.JSONB(...), "postgresql")``，与
``pages.text_layer``（0001）同款——这里的 JSON 只用于结构化读取，没有
``question_extraction_variants.payload`` 那种"必须逐字节保留键序用于哈希"的约束，
用 JSONB 没有顾虑。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision: str = "0006"
down_revision: str | Sequence[str] | None = "0005"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_JSON_TYPE = sa.JSON().with_variant(postgresql.JSONB(astext_type=sa.Text()), "postgresql")


def upgrade() -> None:
    op.add_column("pages", sa.Column("image_hypotheses", _JSON_TYPE, nullable=True))
    op.add_column("documents", sa.Column("text_parse_result", _JSON_TYPE, nullable=True))


def downgrade() -> None:
    op.drop_column("documents", "text_parse_result")
    op.drop_column("pages", "image_hypotheses")
