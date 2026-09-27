"""租户级标签的按名 get-or-create（docs/rebuild/11 Task 9，从 ``jianti_api.routers.tags`` 挪来公开）。

``PUT /questions/{id}/tags``、「采纳 AI 建议」与变式采用（Task 10：变式题的标签按名挂上、
``source = ai``，R13）共用这一份——按名 get-or-create 是同一条规则，不该在路由里写一份、在变式服务里再写一份。

并发兜底靠 ``tags`` 的 ``UniqueConstraint(tenant_id, name)``：两个请求同时决定插入同一个新名时，抢输的一方
回查拿到赢家写的那一行（``insert_tag``），两个请求都成功，``tags`` 只多一行。
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Final
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models.bank import Tag
from jianti_core.errors import ValidationError

#: 单个标签名的长度上限。标签是给人一眼扫过的短词，不是句子——50 与旧系统标签输入框、
#: ``tag_catalog.name`` 的量级一致。
MAX_TAG_NAME_LENGTH: Final[int] = 50

#: 一次请求最多提交多少个标签名（**去重后**计数，见 ``normalize_tag_names``）。超过是
#: 422、**不截断**（同 ``listQuestions`` 对越界 ``pageSize``、``PUT /questions/{id}/regions``
#: 对超量 region 的取舍）。
MAX_TAG_NAMES: Final[int] = 20


def normalize_tag_names(names: Sequence[str]) -> list[str]:
    """``strip`` → 非空/长度校验 → 保序去重 → 数量上限；任何一项不合法都抛类型化 422。

    顺序刻意如此：**去重发生在数量上限之前**——``names`` 里重复的名字不该把客户端判成超限，
    "数量上限"约束的是这道题最终会挂上的标签个数（与"重复名只挂一次"``PUT []`` 清空是同一条
    语义）。逐项 ``strip()`` 在校验之前，所以 ``" 标签A "`` 与 ``"标签A"`` 是同一个名字
    （去重据此生效），strip 后为空即 422。
    """
    normalized: list[str] = []
    seen: set[str] = set()
    for raw in names:
        name = raw.strip()
        if not name:
            raise ValidationError("标签名不能为空或纯空白")
        if len(name) > MAX_TAG_NAME_LENGTH:
            raise ValidationError(f"单个标签名不能超过 {MAX_TAG_NAME_LENGTH} 个字符", name=name)
        if name in seen:
            continue
        seen.add(name)
        normalized.append(name)
    if len(normalized) > MAX_TAG_NAMES:
        raise ValidationError(f"一次最多提交 {MAX_TAG_NAMES} 个标签", count=len(normalized))
    return normalized


async def load_existing_tags(
    session: AsyncSession, *, tenant_id: UUID, names: Sequence[str]
) -> dict[str, Tag]:
    """把 ``names`` 里本租户**已有**的标签一次取回（``name -> Tag``）。

    一条 ``IN`` 查询取回整批，而不是逐名查询——一次 PUT 最多 20 个名字，逐个查会变成 20 条
    SQL。抽成具名函数还有一个作用：并发测试要把它换成"撒谎的预检"来强制走到
    ``insert_tag`` 的 ``IntegrityError`` 分支（同 ``question_number_taken`` 的用法）。
    """
    if not names:
        return {}
    rows = (
        (await session.execute(select(Tag).where(Tag.tenant_id == tenant_id, Tag.name.in_(list(names)))))
        .scalars()
        .all()
    )
    return {tag.name: tag for tag in rows}


async def insert_tag(session: AsyncSession, *, tenant_id: UUID, name: str) -> Tag:
    """插入一个租户级标签；并发撞 ``UniqueConstraint(tenant_id, name)`` 时回查取既有行。

    SAVEPOINT 在 ``add`` **之前**开好：``begin_nested()`` 会先把当前 pending 状态 flush
    一次，若等到 add 之后再开，那次隐式 flush 就落在 try 之外，``IntegrityError`` 会冒成
    500（同 ``patch_question``/``create_question_asset`` 的说明）。

    回查为空说明撞的不是这条唯一约束——原样抛出，不冒认。
    """
    nested = await session.begin_nested()
    tag = Tag(tenant_id=tenant_id, name=name)
    session.add(tag)
    try:
        await session.flush()
    except IntegrityError:
        await nested.rollback()
        existing = (
            await session.execute(select(Tag).where(Tag.tenant_id == tenant_id, Tag.name == name))
        ).scalar_one_or_none()
        if existing is None:
            raise
        return existing
    await nested.commit()
    return tag


async def get_or_create_tags(session: AsyncSession, *, tenant_id: UUID, names: Sequence[str]) -> list[Tag]:
    """按 ``(tenant_id, name)`` get-or-create，返回 ``names`` 顺序的 ``Tag`` 行。

    只对 ``load_existing_tags`` 没找到的名字插入；插入走 ``insert_tag`` 的 SAVEPOINT 路径，
    并发同时决定插入同一个新名时由 ``UniqueConstraint(tenant_id, name)`` 兜住，抢输的一方
    回查拿到赢家写的那一行——两个请求都成功，``tags`` 只多一行。``names`` 由调用方先规范化
    （``normalize_tag_names``，或变式规则层已经从允许目录里筛过的名字）。
    """
    existing = await load_existing_tags(session, tenant_id=tenant_id, names=names)
    resolved: list[Tag] = []
    for name in names:
        tag = existing.get(name)
        if tag is None:
            tag = await insert_tag(session, tenant_id=tenant_id, name=name)
            existing[name] = tag
        resolved.append(tag)
    return resolved


__all__ = [
    "MAX_TAG_NAMES",
    "MAX_TAG_NAME_LENGTH",
    "get_or_create_tags",
    "insert_tag",
    "load_existing_tags",
    "normalize_tag_names",
]
