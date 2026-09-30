"""题目可见性：谁能看见哪道题的**唯一**定义（docs/plan/14 A5，决策 E5，裁定 R5）。

一道题对「租户 ``T`` 里的用户 ``U``」可见，当且仅当::

    (tenant_id = T AND effective_creator = U)            -- 自己创建的（private / school / public 都算）
    OR (tenant_id = T AND visibility = 'school')         -- 本校校本库
    OR (tenant_id = PLATFORM_TENANT_ID AND visibility = 'public')   -- 平台公共题库

``effective_creator = COALESCE(questions.created_by, documents.created_by)``——识题管道的 INSERT 从不写
``questions.created_by``，导入题的「创建者」就是上传那份文档的人（10f 决策 42，``batchDeleteQuestions`` 早就
这么
认）。两列都是 NULL（上传者账号已删）的 private 题谁也看不见，只能靠 ``jianti-admin backfill-creator`` 补。

「自己创建」一支**也限定在本租户**：规格原文没写 ``tenant_id = T``，但一位同时在两所学校任教的老师在 B 校的
请求里
不该看到自己在 A 校导入的私人题（跨租户一律 404 是全局硬规则）。

**已进卷的题（R5）**：试卷 / 作业引用的题读取时只看 ``tenant_id ∈ {T, 平台}``（``readable_tenant_ids``），不看
可见性——公共题下架（平台租户内改回 private）之后，已经组进卷、布置出去的仍然能打印、能作答；只有**新加入**
要过 ``question_visible_condition``。

**合并组（10f）与可见性**：合并组按租户建、不分上传者，同一道题 A、B 两位老师各导入一份，会进同一个组、只有
一个
主版本。``card_condition``（主版本才是卡片）直接叠在可见性上，主版本是 A 的私人题时 B 连自己导入的那份都看不
到——
所以题库检索用 ``visible_card_condition``：组的主版本对调用方可见就是它，否则取组内调用方可见的成员里
``id`` 最小的
那道当这位调用方的卡片（每个组对每位调用方至多一张卡片）。

只产出 SQLAlchemy 条件，不决定 FROM；``effective_creator`` 用相关子查询读 ``documents.created_by``，调用方不必
join ``documents``。
"""

from __future__ import annotations

from collections.abc import Collection
from typing import Final, Literal
from uuid import UUID

from sqlalchemy import ColumnElement, and_, exists, false, or_, select, true
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from jianti_adapters.bank.question_groups import QuestionEntity
from jianti_adapters.db.enums import QuestionVisibility
from jianti_adapters.db.models.bank import Question, QuestionMergeGroup
from jianti_adapters.db.models.ingestion import Document
from jianti_adapters.db.models.papers import PaperItem
from jianti_adapters.db.models.teaching import AssignmentItem
from jianti_core.types import PLATFORM_TENANT_ID

#: 「可见」的三支里，跨租户只有这一种：平台租户 + ``public``。
PUBLIC_VISIBILITY: Final = QuestionVisibility.PUBLIC


def readable_tenant_ids(tenant_id: UUID) -> tuple[UUID, ...]:
    """一道**已被本租户引用**的题（试卷条目 / 作业题 / 错题本）可能属于哪些租户：本租户与平台租户（R5）。

    也用来收窄「按题 id 取附属行」（标签、题图、材料、来源）的租户谓词——题 id 已经过可见性或引用校验，这里只是
    不让附属查询把平台租户的行漏掉，同时仍然挡住第三个租户。
    """
    if tenant_id == PLATFORM_TENANT_ID:
        return (tenant_id,)
    return (tenant_id, PLATFORM_TENANT_ID)


def created_by_condition(user_id: UUID | None, question: QuestionEntity = Question) -> ColumnElement[bool]:
    """``COALESCE(question.created_by, documents.created_by) = user_id``（``user_id`` 为空恒假）。

    写成「``created_by`` 命中，或 ``created_by`` 为空且文档上传者命中」——与 ``COALESCE`` 逐行等价，且不需要
    调用方 join ``documents``。
    """
    if user_id is None:
        return false()
    document = aliased(Document)  # 别名：外层常已 join documents，不能被自动关联吃掉 FROM
    uploaded_by_user = exists(
        select(document.id).where(document.id == question.document_id, document.created_by == user_id)
    )
    return or_(question.created_by == user_id, and_(question.created_by.is_(None), uploaded_by_user))


def question_visible_condition(
    tenant_id: UUID, user_id: UUID | None, question: QuestionEntity = Question
) -> ColumnElement[bool]:
    """E5 的单一谓词（见模块说明）。``question`` 可以是 ``aliased(Question)``。"""
    return or_(
        and_(question.tenant_id == tenant_id, created_by_condition(user_id, question)),
        and_(question.tenant_id == tenant_id, question.visibility == QuestionVisibility.SCHOOL),
        and_(question.tenant_id == PLATFORM_TENANT_ID, question.visibility == PUBLIC_VISIBILITY),
    )


#: 题库检索的来源范围（docs/plan/14 D1）：``all`` = 单一谓词的全部三支（默认，与 A5 相同）；其余各取一支。
BankVisibilityScope = Literal["all", "mine", "school", "public"]


def visibility_scope_condition(
    scope: BankVisibilityScope, tenant_id: UUID, user_id: UUID | None, question: QuestionEntity = Question
) -> ColumnElement[bool]:
    """把 ``question_visible_condition`` 收窄到其中一支（调用方另外叠加完整谓词，这里只做收窄）。

    - ``mine``：本租户、有效创建者是调用方（含已共享到校本 / 被采纳的自己的题）；
    - ``school``：本租户 ``school``（含自己共享的）；
    - ``public``：平台 ``public``；
    - ``all``：不收窄。
    """
    if scope == "mine":
        return and_(question.tenant_id == tenant_id, created_by_condition(user_id, question))
    if scope == "school":
        return and_(question.tenant_id == tenant_id, question.visibility == QuestionVisibility.SCHOOL)
    if scope == "public":
        return and_(question.tenant_id == PLATFORM_TENANT_ID, question.visibility == PUBLIC_VISIBILITY)
    return true()


def shared_visible_condition(tenant_id: UUID, question: QuestionEntity = Question) -> ColumnElement[bool]:
    """不看「自己创建」的那两支：本校 ``school`` ∪ 平台 ``public``。

    学生的自主练习池用（docs/plan/13 R14：教师的私人题永远不进练习；学生自己不会有创建的题）。
    """
    return or_(
        and_(question.tenant_id == tenant_id, question.visibility == QuestionVisibility.SCHOOL),
        and_(question.tenant_id == PLATFORM_TENANT_ID, question.visibility == PUBLIC_VISIBILITY),
    )


def referenced_by_tenant_condition(
    tenant_id: UUID, question: QuestionEntity = Question
) -> ColumnElement[bool]:
    """这道题已被本租户的试卷条目或作业题引用（R5：已进卷的题下架后仍然可读）。"""
    paper_item = aliased(PaperItem)
    assignment_item = aliased(AssignmentItem)
    return or_(
        exists(
            select(paper_item.paper_id).where(
                paper_item.tenant_id == tenant_id, paper_item.question_id == question.id
            )
        ),
        exists(
            select(assignment_item.assignment_id).where(
                assignment_item.tenant_id == tenant_id, assignment_item.question_id == question.id
            )
        ),
    )


def visible_card_condition(
    tenant_id: UUID, user_id: UUID | None, question: QuestionEntity = Question, *, shared_only: bool = False
) -> ColumnElement[bool]:
    """这道题是不是**这位调用方**的卡片（调用方另外负责 ``question_visible_condition``）。

    - 不在合并组里 → 是；
    - 是组的主版本 → 是；
    - 否则 → 组内没有「对调用方可见、且（是主版本 或 ``id`` 比它小）」的其他成员。

    主版本可见时它挡住所有非主成员、自己是卡片（与 ``card_condition`` 相同）；主版本不可见时，可见成员里
    ``id`` 最小
    的那道是卡片。``shared_only`` 时成员可见性按 ``shared_visible_condition``（练习池）。
    """
    group = aliased(QuestionMergeGroup)
    is_main = exists(
        select(group.id).where(
            group.id == question.merge_group_id,
            group.main_question_id == question.id,
        )
    )
    member = aliased(Question)
    member_group = aliased(QuestionMergeGroup)
    member_visible = (
        shared_visible_condition(tenant_id, member)
        if shared_only
        else question_visible_condition(tenant_id, user_id, member)
    )
    better_member = exists(
        select(member.id)
        .join(member_group, member_group.id == member.merge_group_id)
        .where(
            member.merge_group_id == question.merge_group_id,
            member.id != question.id,
            or_(member.id == member_group.main_question_id, member.id < question.id),
            member_visible,
        )
    )
    return or_(question.merge_group_id.is_(None), is_main, ~better_member)


async def get_visible_question(
    session: AsyncSession, *, tenant_id: UUID, user_id: UUID | None, question_id: UUID
) -> Question | None:
    """按 id 取一道对 ``(tenant_id, user_id)`` 可见的题；不存在 / 不可见（含同校别人的私人题）→ ``None``。

    题目详情 / 编辑 / 题图 / 标签等「按题 id」的端点都走它，由调用方翻成 404（不是 403，不泄露存在性）。
    """
    return (
        await session.execute(
            select(Question).where(Question.id == question_id, question_visible_condition(tenant_id, user_id))
        )
    ).scalar_one_or_none()


async def visible_question_ids(
    session: AsyncSession, *, tenant_id: UUID, user_id: UUID | None, ids: Collection[UUID]
) -> frozenset[UUID]:
    """``ids`` 里对 ``(tenant_id, user_id)`` 可见的那些（批量移动 / 删除用：不可见的按「不存在」处理）。"""
    if not ids:
        return frozenset()
    return frozenset(
        (
            await session.execute(
                select(Question.id).where(
                    Question.id.in_(list(ids)), question_visible_condition(tenant_id, user_id)
                )
            )
        ).scalars()
    )


__all__ = [
    "PUBLIC_VISIBILITY",
    "BankVisibilityScope",
    "created_by_condition",
    "get_visible_question",
    "question_visible_condition",
    "readable_tenant_ids",
    "referenced_by_tenant_condition",
    "shared_visible_condition",
    "visibility_scope_condition",
    "visible_card_condition",
    "visible_question_ids",
]
