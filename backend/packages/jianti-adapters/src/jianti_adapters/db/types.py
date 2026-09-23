"""列类型别名：JSON 变体、金额/分值精度、按域复用的枚举列构造器。

见 docs/rebuild/04 §2 表格与 §4.5。
"""

from __future__ import annotations

from enum import StrEnum
from typing import Any

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

#: 默认 JSON 列——PostgreSQL 用 JSONB（可索引可查询），SQLite（单测/开发期，决策 2）
#: 退化为普通 JSON。绝大多数 *_json 列用这个。
JSONB_: sa.types.TypeEngine[Any] = sa.JSON().with_variant(
    postgresql.JSONB(astext_type=sa.Text()), "postgresql"
)

#: 保序 JSON——PG 原生 json 类型按原始文本存储，插入顺序不会被打乱（JSONB 会重排对象键）。
#: R3（docs/rebuild/11 变式内容哈希）要求 questions.options / variation_candidates.content_json /
#: question_extraction_variants.payload_json 这三类「数组套对象」的列逐字节保留原始键序，
#: 哈希函数从这些列读出来的结构必须和写进去时完全一致，否则跨语言黄金测试会对不上。
ORDERED_JSON: sa.types.TypeEngine[Any] = sa.JSON()

#: 有序字符串数组——PG 原生 array 保留元素顺序；SQLite（决策 2 的开发期路径）退化为 JSON 数组，
#: 同样保序。用于 submission_answers 的 choice_keys / image_keys（见 docs/rebuild/13）。
TEXT_ARRAY: sa.types.TypeEngine[Any] = postgresql.ARRAY(sa.Text()).with_variant(sa.JSON(), "sqlite")

#: 分值列：questions.score、paper_items.score、assignment_items.max_score、
#: submission_scores.score 等统一用这个精度——旧 schema 在 INTEGER 和 REAL 之间不一致
#: （见 docs/rebuild/04 §E 的移植笔记），浮点分值会在 submissions.total_score 累加比对时漂移。
SCORE = sa.Numeric(6, 2)

#: 金额列（人民币）：usage_records.cost_cny。
MONEY = sa.Numeric(12, 6)

#: 每百万 token 单价列：model_profiles 的四个价格字段。
PRICE = sa.Numeric(12, 4)

def enum_col[EnumT: StrEnum](py_enum: type[EnumT], name: str, length: int = 32) -> sa.Enum:
    """VARCHAR(length) + 具名 CHECK 约束，代替 PostgreSQL 原生 ENUM 类型。

    原生 ENUM 的 ``ALTER TYPE … ADD VALUE`` 不能和同一事务里的使用混用、且值不可删除；
    CHECK 约束可以自由增删改，且 SQLite（决策 2：开发期可用 SQLite）也能跑。

    每次调用都返回一个新的 ``sa.Enum`` 实例——同一个 StrEnum 被多张表复用时
    （比如 ``kind`` 这种通用名），SQLAlchemy 的 SchemaType 如果被同一个对象跨表共享，
    会在建表/建约束时产生绑定歧义。``name=`` 是必填参数：省略的话，docs/rebuild/04 §5
    的命名约定里 ``%(constraint_name)s`` token 解析为空，CHECK 约束名不稳定，
    ``alembic revision --autogenerate`` 会产生噪音差异。约定：``name="<表名>_<列名>"``。

    ``values_callable`` 是必填的——不传的话 SQLAlchemy 默认用 Python 枚举的**成员名**
    （``TenantKind.SCHOOL`` → 存 ``"SCHOOL"``）而不是 ``.value``（``"school"``），
    CHECK 约束和实际写入的小写值对不上，第一次插入就会被自己建的约束拒绝。
    """
    return sa.Enum(
        py_enum,
        native_enum=False,
        create_constraint=True,
        length=length,
        name=name,
        validate_strings=True,
        values_callable=lambda enum_cls: [member.value for member in enum_cls],
    )
