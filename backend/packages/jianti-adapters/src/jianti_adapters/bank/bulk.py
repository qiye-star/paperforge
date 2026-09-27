"""批量移动 / 批量删除题目：把选中的 id 展开成整组（docs/rebuild/11 R19）。

「卡片＝主版本那一行」（R18），但移动/删除作用于**整个来源题集合**——教师在题库里点一张合并
卡片挪文件夹或删除，动的是它背后的全部来源题，不能只挪/删主版本那一行、留下没人认领的成员。

规则本身（一道题属于哪个组、组里有谁）就是 ``question_merge_groups``/``questions.merge_group_id``
的既有事实，这里只做取数——纯读，不落库、不改任何行；两条端点各自的写路径（``UPDATE
folder_id``、``DELETE`` 组行再删题）留在 ``routers/questions.py``，形状差异太大，不值得在这里
抽一个"批量写"的公共壳。

不放进 ``jianti_adapters.bank.question_groups``：那个模块是"同一道题合并显示"这条产品概念（10f）
的读写全集，本文件是 11 阶段批量操作专属的一层薄封装，调用方只有 ``routers/questions.py`` 的两个
批量端点——分开放，question_groups.py 改动时不必担心牵动批量操作。
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models.bank import Question


@dataclass(frozen=True, slots=True)
class ExpandedSelection:
    """展开后的选中题目——``moveQuestionsToFolder``/``batchDeleteQuestions`` 都先展开成整组
    再落库。``group_ids`` 只在删除时有用（先删组行，主版本外键才不会拦住后面的删题）。
    """

    question_ids: frozenset[UUID]
    group_ids: frozenset[UUID]


async def expand_to_groups(
    session: AsyncSession, *, tenant_id: UUID, ids: Sequence[UUID]
) -> ExpandedSelection:
    """把 ``ids`` 换成各自所在合并组的全部成员（不在组里就是它自己），去重。

    调用方已经按租户校验过 ``ids`` 全部存在（404 由调用方负责，不在这里做）；这里只做"组展开"
    这一步，固定两条查询（不随 ``ids`` 里有多少个组增长）。
    """
    unique_ids = frozenset(ids)
    raw_group_ids = (
        await session.execute(
            select(Question.merge_group_id).where(
                Question.tenant_id == tenant_id,
                Question.id.in_(unique_ids),
                Question.merge_group_id.is_not(None),
            )
        )
    ).scalars()
    # ``merge_group_id`` 的列类型是 ``UUID | None``——上面的 ``is_not(None)`` 谓词在 SQL 层面
    # 已经保证结果不含 NULL，但 mypy 看不出这一点，这里再过滤一次让类型收窄到 ``frozenset[UUID]``。
    group_ids = frozenset(group_id for group_id in raw_group_ids if group_id is not None)
    members: frozenset[UUID] = frozenset()
    if group_ids:
        members = frozenset(
            (
                await session.execute(
                    select(Question.id).where(
                        Question.tenant_id == tenant_id,
                        Question.merge_group_id.in_(group_ids),
                    )
                )
            ).scalars()
        )
    return ExpandedSelection(question_ids=unique_ids | members, group_ids=group_ids)
