"""统一分页/排序：docs/rebuild/06 §二。``{items, pagination}`` 取代旧系统按资源各异的键名

（``{questions, pagination}``），前端才能写一个通用的列表 Hook。

## 分页参数必须整体作为一个 query 依赖

FastAPI（0.141）的 ``Annotated[Model, Query()]`` 只在它是**唯一** query 字段时才把模型字段
展开成独立的 query 参数（``fastapi/dependencies/utils.py`` 的 ``request_params_to_args``：
``len(fields) == 1`` 才走展开分支）。所以每个分页端点的**全部** query 参数都必须放进
``PageParams`` 的子类里，不能在函数签名上另外声明裸的 query 参数——那样会得到一个要求
传整个 JSON 对象的诡异 422，而不是分别校验每个字段。

## 分页行为相对旧系统是故意的破坏性变更

旧系统 ``lib/question-repository.ts`` 的 ``searchApprovedQuestions`` 对超出上限的
``pageSize`` 是 ``Math.min(100, ...)`` 静默截断，返回 200。这里用 ``le=100`` 让它变成
**422**——旧系统的行为会让客户端以为自己拿到了完整的一页，实际被悄悄砍掉了。
"""

from __future__ import annotations

from dataclasses import dataclass

from pydantic import Field

from jianti_api.schemas import CamelModel
from jianti_core.errors import ValidationError


class Pagination(CamelModel):
    page: int
    page_size: int
    total: int
    page_count: int

    @classmethod
    def build(cls, params: PageParams, total: int) -> Pagination:
        page_count = -(-total // params.page_size) if total else 0  # 向上取整；total=0 时是 0 页不是 1 页
        return cls(page=params.page, page_size=params.page_size, total=total, page_count=page_count)


class Page[ItemT](CamelModel):
    items: list[ItemT]
    pagination: Pagination


class PageParams(CamelModel):
    """每个分页端点的 query 依赖基类，各资源按需子类化加自己的筛选字段——见模块文档字符串，

    子类新增的字段必须留在这一个模型里，不能作为函数签名上独立的 query 参数。
    """

    page: int = Field(1, ge=1)
    page_size: int = Field(30, ge=1, le=100)
    #: 形状层面的校验（字母数字字段名、逗号分隔、可选前导 ``-``）。具体哪些字段名合法是
    #: 每个资源自己的事——那一层语义校验在 parse_sort()，不能放进这个共享模型。
    sort: str | None = Field(None, pattern=r"^-?[a-zA-Z][a-zA-Z0-9]*(,-?[a-zA-Z][a-zA-Z0-9]*)*$")


@dataclass(frozen=True, slots=True)
class SortKey:
    field: str
    descending: bool = False


def parse_sort(
    raw: str | None,
    *,
    allowed: frozenset[str],
    default: tuple[SortKey, ...] = (),
) -> tuple[SortKey, ...]:
    """把 ``sort=-updatedAt,title`` 解析并校验成 ``SortKey`` 序列。

    **永远在末尾追加 ``id`` 升序作为并列时的 tie-breaker**（除非调用方已经显式排了
    ``id``）——``updated_at`` 不是唯一列，没有 tie-breaker 时同一秒更新的两行在第 1、2 页
    之间可能重复出现或被漏掉，这是分页最容易被忽视的正确性 bug。

    列名到实际 SQLAlchemy 列的映射是各资源路由自己的事（模块级 ``dict[str,
    InstrumentedAttribute]``，绝不把字段名拼进 SQL 字符串），这里只处理字符串层面。
    """
    keys: list[SortKey]
    if not raw:
        keys = list(default)
    else:
        keys = []
        seen: set[str] = set()
        for segment in raw.split(","):
            descending = segment.startswith("-")
            field = segment[1:] if descending else segment
            if field not in allowed:
                raise ValidationError(
                    "不支持的排序字段", sort_field=field, allowed=sorted(allowed)
                )
            if field in seen:
                raise ValidationError("排序字段重复", sort_field=field)
            seen.add(field)
            keys.append(SortKey(field=field, descending=descending))

    if not keys or keys[-1].field != "id":
        keys.append(SortKey(field="id", descending=False))
    return tuple(keys)
