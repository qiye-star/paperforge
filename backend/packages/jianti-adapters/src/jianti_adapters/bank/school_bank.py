"""校本库（docs/plan/14 C3）：共享 / 取消共享、校管列表 / 详情 / 下架、教师贡献统计的取数与落库。

**只动可见性，不删任何东西**：``visibility`` 在 ``private`` / ``school`` 之间切换。共享由题目的**有效创建者**
（``COALESCE(questions.created_by, documents.created_by)``）自己做；下架由校管做，只作用于本租户
``visibility = 'school'`` 的行。已进卷的题读取不看可见性（R5，见 ``visibility.py``），所以下架不会弄坏旧卷、
旧作业。

**合并组**：共享 / 取消共享按整组展开，但只动**调用方自己创建的**成员——同组里别的老师的私人题不属于调用方，
不能被他共享出去；共享时展开出的成员还须是已入库的题（未入库的静默跳过，只有请求里明确点名的才 422）。校本库的
卡片（列表 / 统计口径）＝ 不在组里的题、组的主版本，或主版本没共享时组内已共享成员里 ``id`` 最小的一道（即
``visible_card_condition(shared_only=True)``：每个组至多一张校本卡片，且与教师题库检索看到的一致）。
"""

from __future__ import annotations

from collections.abc import Collection, Sequence
from dataclasses import dataclass
from uuid import UUID

from sqlalchemy import ColumnElement, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.bank.bulk import expand_to_groups
from jianti_adapters.bank.question_groups import card_condition, in_bank_condition
from jianti_adapters.bank.search_repository import _stage_condition
from jianti_adapters.bank.visibility import created_by_condition, visible_card_condition
from jianti_adapters.db.enums import QuestionVisibility
from jianti_adapters.db.models.bank import Question
from jianti_adapters.db.models.ingestion import Document
from jianti_core.errors import NotFoundError, QuestionNotInBankError
from jianti_core.time import now
from jianti_domains.bank.search import escape_like
from jianti_domains.taxonomy import EducationStage

_LIKE_ESCAPE = "\\"


@dataclass(frozen=True, slots=True)
class VisibilityChange:
    #: 这次真正改了可见性的题数（已经是目标状态的不算）。
    updated: int
    #: 命中的全部题（请求的 + 展开的调用方自己的组内成员），按 ``id`` 排序，已是目标状态。
    questions: list[Question]
    #: 这次真正改了可见性的题 id（写审计用）。
    changed_ids: frozenset[UUID] = frozenset()


async def _in_bank_ids(session: AsyncSession, *, tenant_id: UUID, ids: Collection[UUID]) -> frozenset[UUID]:
    if not ids:
        return frozenset()
    return frozenset(
        (
            await session.execute(
                select(Question.id)
                .join(Document, Document.id == Question.document_id)
                .where(
                    Question.tenant_id == tenant_id,
                    Question.id.in_(ids),
                    in_bank_condition(Question, Document),
                )
            )
        ).scalars()
    )


async def set_own_visibility(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    user_id: UUID,
    ids: Collection[UUID],
    visibility: QuestionVisibility,
) -> VisibilityChange:
    """教师把自己的题共享到校本库 / 改回私人。

    ``ids`` 里只要有一个不是「本租户且有效创建者是调用方」的题（含不存在、同校别人的、别校的、平台的）→
    ``NotFoundError``（整批不动）。共享时请求里点名的题必须已入库，否则 ``QuestionNotInBankError``。
    """
    if visibility not in (QuestionVisibility.SCHOOL, QuestionVisibility.PRIVATE):
        raise ValueError(f"不支持的目标可见性：{visibility}")
    requested = frozenset(ids)
    owned = await _owned_ids(session, tenant_id=tenant_id, user_id=user_id, ids=requested)
    if owned != requested:
        raise NotFoundError()

    sharing = visibility == QuestionVisibility.SCHOOL
    if sharing:
        not_in_bank = requested - await _in_bank_ids(session, tenant_id=tenant_id, ids=requested)
        if not_in_bank:
            raise QuestionNotInBankError(question_ids=sorted(str(question_id) for question_id in not_in_bank))

    expanded = (await expand_to_groups(session, tenant_id=tenant_id, ids=list(requested))).question_ids
    targets = await _owned_ids(session, tenant_id=tenant_id, user_id=user_id, ids=expanded)
    if sharing:
        extra = targets - requested
        targets = requested | await _in_bank_ids(session, tenant_id=tenant_id, ids=extra)
    return await _apply(session, tenant_id=tenant_id, target_ids=targets, visibility=visibility)


async def _owned_ids(
    session: AsyncSession, *, tenant_id: UUID, user_id: UUID, ids: Collection[UUID]
) -> frozenset[UUID]:
    if not ids:
        return frozenset()
    return frozenset(
        (
            await session.execute(
                select(Question.id).where(
                    Question.tenant_id == tenant_id,
                    Question.id.in_(ids),
                    created_by_condition(user_id),
                )
            )
        ).scalars()
    )


async def _apply(
    session: AsyncSession, *, tenant_id: UUID, target_ids: Collection[UUID], visibility: QuestionVisibility
) -> VisibilityChange:
    changed = frozenset(
        (
            await session.execute(
                select(Question.id).where(
                    Question.tenant_id == tenant_id,
                    Question.id.in_(target_ids),
                    Question.visibility != visibility,
                )
            )
        ).scalars()
    )
    if changed:
        await session.execute(
            update(Question)
            .where(Question.tenant_id == tenant_id, Question.id.in_(changed))
            .values(visibility=visibility, updated_at=now())
            .execution_options(synchronize_session=False)
        )
    rows = list(
        (
            await session.execute(
                select(Question)
                .where(Question.tenant_id == tenant_id, Question.id.in_(target_ids))
                .order_by(Question.id)
                .execution_options(populate_existing=True)
            )
        )
        .scalars()
        .all()
    )
    return VisibilityChange(updated=len(changed), questions=rows, changed_ids=changed)


async def takedown_school_questions(
    session: AsyncSession, *, tenant_id: UUID, ids: Collection[UUID]
) -> list[Question]:
    """校管把本校校本库的题改回 ``private``（不删）。只作用于本租户 ``visibility = 'school'`` 的行；

    ``ids`` 里有任何一个不是（不存在 / 别校 / 已是私人）→ ``NotFoundError``（整批不动）。
    合并组的其他成员不展开——下架的正是列表里那张卡片所指的题；同组里别的已共享成员仍可能顶上成为卡片，
    校管要下架它们需要逐个点名。
    """
    requested = frozenset(ids)
    found = frozenset(
        (
            await session.execute(
                select(Question.id).where(
                    Question.tenant_id == tenant_id,
                    Question.id.in_(requested),
                    Question.visibility == QuestionVisibility.SCHOOL,
                )
            )
        ).scalars()
    )
    if found != requested:
        raise NotFoundError()
    change = await _apply(
        session, tenant_id=tenant_id, target_ids=requested, visibility=QuestionVisibility.PRIVATE
    )
    return change.questions


async def get_school_question(
    session: AsyncSession, *, tenant_id: UUID, question_id: UUID
) -> Question | None:
    return (
        await session.execute(
            select(Question).where(
                Question.id == question_id,
                Question.tenant_id == tenant_id,
                Question.visibility == QuestionVisibility.SCHOOL,
            )
        )
    ).scalar_one_or_none()


def _effective_creator() -> ColumnElement[UUID | None]:
    """``COALESCE(questions.created_by, documents.created_by)``——调用方必须已 join ``documents``。"""
    return func.coalesce(Question.created_by, Document.created_by)


def _school_card_conditions(tenant_id: UUID) -> list[ColumnElement[bool]]:
    return [
        Question.tenant_id == tenant_id,
        Question.visibility == QuestionVisibility.SCHOOL,
        in_bank_condition(Question, Document),
        visible_card_condition(tenant_id, None, Question, shared_only=True),
    ]


@dataclass(frozen=True, slots=True)
class SchoolQuestionRow:
    question: Question
    creator_id: UUID | None
    subject: str | None
    grade: str | None
    document_name: str


@dataclass(frozen=True, slots=True)
class SchoolQuestionPage:
    rows: list[SchoolQuestionRow]
    total: int


async def list_school_questions(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    teacher_id: UUID | None = None,
    keyword: str | None = None,
    subject: str | None = None,
    stage: EducationStage | None = None,
    offset: int = 0,
    limit: int = 30,
) -> SchoolQuestionPage:
    filters = _school_card_conditions(tenant_id)
    if teacher_id is not None:
        filters.append(created_by_condition(teacher_id))
    if keyword:
        filters.append(Question.stem.ilike(f"%{escape_like(keyword)}%", escape=_LIKE_ESCAPE))
    if subject:
        filters.append(Document.subject == subject)
    if stage is not None:
        filters.append(_stage_condition(stage))

    base = select(Question.id).join(Document, Document.id == Question.document_id).where(*filters)
    total = (await session.execute(select(func.count()).select_from(base.subquery()))).scalar_one()
    result = await session.execute(
        select(Question, _effective_creator(), Document.subject, Document.grade, Document.name)
        .join(Document, Document.id == Question.document_id)
        .where(*filters)
        .order_by(Question.updated_at.desc(), Question.id)
        .offset(offset)
        .limit(limit)
    )
    rows = [
        SchoolQuestionRow(
            question=question, creator_id=creator, subject=subject_, grade=grade, document_name=doc_name
        )
        for question, creator, subject_, grade, doc_name in result.all()
    ]
    return SchoolQuestionPage(rows=rows, total=total)


async def creator_facts(
    session: AsyncSession, *, tenant_id: UUID, question_id: UUID
) -> tuple[UUID | None, str | None, str | None]:
    """一道题的（有效创建者, 学科, 年级）。"""
    row = (
        await session.execute(
            select(_effective_creator(), Document.subject, Document.grade)
            .select_from(Question)
            .join(Document, Document.id == Question.document_id)
            .where(Question.id == question_id, Question.tenant_id == tenant_id)
        )
    ).one()
    return row[0], row[1], row[2]


@dataclass(frozen=True, slots=True)
class ContributionRow:
    user_id: UUID
    shared_count: int
    approved_count: int


async def contributions_by_creator(
    session: AsyncSession, *, tenant_id: UUID, user_ids: Sequence[UUID]
) -> list[ContributionRow]:
    """每位有效创建者（限 ``user_ids``，即本租户成员）的「校本卡片数」与「已入库卡片数」。

    已入库卡片＝本人创建、已入库、且是合并组主版本（或不在组里）的题；校本卡片见模块说明。两个口径分开求。
    """
    if not user_ids:
        return []
    creator = _effective_creator()
    approved: dict[UUID, int] = {
        row[0]: row[1]
        for row in (
            await session.execute(
                select(creator, func.count())
                .select_from(Question)
                .join(Document, Document.id == Question.document_id)
                .where(
                    Question.tenant_id == tenant_id,
                    in_bank_condition(Question, Document),
                    card_condition(Question),
                    creator.in_(list(user_ids)),
                )
                .group_by(creator)
            )
        ).all()
    }
    shared: dict[UUID, int] = {
        row[0]: row[1]
        for row in (
            await session.execute(
                select(creator, func.count())
                .select_from(Question)
                .join(Document, Document.id == Question.document_id)
                .where(*_school_card_conditions(tenant_id), creator.in_(list(user_ids)))
                .group_by(creator)
            )
        ).all()
    }
    return [
        ContributionRow(
            user_id=user_id,
            shared_count=int(shared.get(user_id, 0)),
            approved_count=int(approved.get(user_id, 0)),
        )
        for user_id in user_ids
    ]


__all__ = [
    "ContributionRow",
    "SchoolQuestionPage",
    "SchoolQuestionRow",
    "VisibilityChange",
    "contributions_by_creator",
    "creator_facts",
    "get_school_question",
    "list_school_questions",
    "set_own_visibility",
    "takedown_school_questions",
]
