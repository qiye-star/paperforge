"""SQLAlchemy 2.0 声明式基类：命名约定 + 类型映射，全库共用一份。

命名约定挂在 Base.metadata 上而不是 alembic/env.py 里——这样模型定义与
``alembic revision --autogenerate`` 共用同一份约定，手写的 ``op.create_index()``
也不会绕开它。取自 docs/rebuild/04 §5。
"""

from __future__ import annotations

from datetime import datetime
from decimal import Decimal
from typing import Any, Final

from sqlalchemy import MetaData, Text
from sqlalchemy.orm import DeclarativeBase
from sqlalchemy.types import DateTime, Numeric

from jianti_adapters.db.types import JSONB_

NAMING_CONVENTION: Final[dict[str, str]] = {
    "ix": "ix_%(table_name)s_%(column_0_N_name)s",
    "uq": "uq_%(table_name)s_%(column_0_N_name)s",
    "ck": "ck_%(table_name)s_%(constraint_name)s",
    "fk": "fk_%(table_name)s_%(column_0_name)s_%(referred_table_name)s",
    "pk": "pk_%(table_name)s",
}


class Base(DeclarativeBase):
    """全部业务模型的公共基类。

    ``type_annotation_map`` 把两条规则从「审查清单」变成「类型系统属性」：
    - ``datetime → DateTime(timezone=True)``：R4（docs/rebuild/04 §3）要求的
      timestamptz，写在这里之后，任何模型只要标注 ``Mapped[datetime]`` 就自动拿到
      正确的列类型，不需要每张表手写一遍、也不可能漏写。
    - ``dict[str, Any]`` / ``list[Any]`` → JSONB：默认 JSON 列的形状。
      需要保序（R3，见 db/types.py 的 ORDERED_JSON）的少数列在模型里显式覆盖，
      不走这个默认映射。
    """

    metadata = MetaData(naming_convention=NAMING_CONVENTION)

    type_annotation_map = {  # noqa: RUF012 -- SQLAlchemy 要求这是可变的类属性，不是 ClassVar
        datetime: DateTime(timezone=True),
        str: Text(),
        Decimal: Numeric(6, 2),
        dict[str, Any]: JSONB_,
        list[Any]: JSONB_,
    }
