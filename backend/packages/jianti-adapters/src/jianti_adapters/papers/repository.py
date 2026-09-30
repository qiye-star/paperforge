"""试卷的数据库读写（docs/plan/12 Task 2）：试卷库、打开、条目整表替换、可用性、删除、复制。

规则在 ``jianti_domains.papers``（``items.check_items`` 的数量 / 去重 / 板块 / 分值 / 材料连续，
``settings.settings_from_stored`` 的宽容读取）；这里只取数与落库：

- ``load_library``：文件夹一条查询（``LEFT JOIN`` 直属试卷数）+ 试卷一条查询（三个标量子查询：题数、
  总分、被作业引用次数），``ORDER BY updated_at DESC, id``——查询条数与试卷数无关。
- ``check_question_availability``（R8）：**新增**条目必须是调用方题库里的卡片（docs/plan/14 A5 可见、
  ``approved``、文档 ``complete``、调用方的合并卡片）；``keep``（本卷已保存的题）即使后来离开题库、或平台公
  共题
  下架（R5）也允许原样保留——卷是引用快照。条目可以引用平台租户的题（公共题库），其余查询仍只认本租户。
  顺带返回每道题的 ``material_id``，供 ``check_items`` 判材料连续。
- ``write_items``：保存是整表替换——先 ``DELETE`` 再按下标写 ``position``；
  ``uq_paper_items_paper_id_position`` 兜住并发写乱序（R3）。
- ``delete_paper``（R10）：先数 ``assignments``（SQLite 测试里没有外键也能触发），再删；并发布置撞上
  ``assignments.paper_id`` 的 RESTRICT 时把 ``IntegrityError`` 翻译成同一个 ``PaperAssignedError``。
- ``copy_paper``（R23）：标题加「（副本）」、同文件夹、设置与条目原样复制，条目不做可用性校验。

每条查询都带 ``tenant_id`` 谓词；跨租户与不存在一律 ``NotFoundError``（404）。
"""

from __future__ import annotations

import copy
from collections.abc import Collection, Sequence
from dataclasses import dataclass
from decimal import Decimal
from typing import Any, Final
from uuid import UUID

from sqlalchemy import ColumnElement, ScalarSelect, and_, case, delete, func, insert, literal, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.bank.question_groups import in_bank_condition
from jianti_adapters.bank.visibility import (
    question_visible_condition,
    readable_tenant_ids,
    visible_card_condition,
)
from jianti_adapters.db.models.bank import Question
from jianti_adapters.db.models.ingestion import Document
from jianti_adapters.db.models.papers import Paper, PaperFolder, PaperItem
from jianti_adapters.db.models.teaching import Assignment
from jianti_core.errors import NotFoundError, PaperAssignedError, PaperQuestionUnavailableError
from jianti_domains.papers.items import ItemSpec
from jianti_domains.papers.settings import PaperSettings, settings_from_stored
from jianti_domains.taxonomy import EducationStage

#: 读到不合 v1 的旧设置时回落的学科 / 学段——与前端 ``useEducationScope`` 的默认教学范围一致
#: （数学 · 初中）。``papers`` 表没有学科 / 学段列，它们只存在 ``settings`` 里。
FALLBACK_SUBJECT: Final = "数学"
FALLBACK_STAGE: Final[EducationStage] = "middle"

#: 复制一份的标题后缀（R23）；拼上后超过标题上限时先截原标题。
COPY_SUFFIX: Final = "（副本）"
MAX_TITLE_LENGTH: Final = 120


@dataclass(frozen=True)
class PaperRecord:
    paper: Paper
    #: ``position`` 升序。
    items: list[PaperItem]


@dataclass(frozen=True)
class LibrarySummary:
    paper: Paper
    question_count: int
    total_score: Decimal
    assignment_count: int


def paper_settings(paper: Paper) -> PaperSettings:
    """``papers.settings`` 的宽容读取（R2）：不合 v1 → 课堂测试 + 默认教学范围。"""
    return settings_from_stored(
        paper.settings, fallback_subject=FALLBACK_SUBJECT, fallback_stage=FALLBACK_STAGE
    )


def _as_decimal(value: object) -> Decimal:
    """``SUM(numeric)`` 在 PostgreSQL 是 ``Decimal``，在 SQLite 可能是 ``int``/``float``。"""
    if isinstance(value, Decimal):
        return value
    return Decimal(str(value if value is not None else 0))


def _summary_columns(tenant_id: UUID) -> tuple[ScalarSelect[Any], ScalarSelect[Any], ScalarSelect[Any]]:
    """试卷摘要的三个标量子查询（相关于外层的 ``papers`` 行）：题数、总分、被作业引用次数。"""
    item_scope = and_(PaperItem.tenant_id == tenant_id, PaperItem.paper_id == Paper.id)
    question_count = select(func.count()).select_from(PaperItem).where(item_scope).scalar_subquery()
    score_total = select(func.coalesce(func.sum(PaperItem.score), 0)).where(item_scope).scalar_subquery()
    assignment_count = (
        select(func.count())
        .select_from(Assignment)
        .where(Assignment.tenant_id == tenant_id, Assignment.paper_id == Paper.id)
        .scalar_subquery()
    )
    return question_count, score_total, assignment_count


async def load_library(
    session: AsyncSession, *, tenant_id: UUID
) -> tuple[list[tuple[PaperFolder, int]], list[LibrarySummary]]:
    """文件夹（带直属试卷数，``created_at, id`` 序）+ 试卷摘要（``updated_at DESC, id`` 序）。两条查询。"""
    direct = (
        select(Paper.folder_id.label("folder_id"), func.count().label("paper_count"))
        .where(Paper.tenant_id == tenant_id, Paper.folder_id.is_not(None))
        .group_by(Paper.folder_id)
        .subquery()
    )
    folder_rows = (
        await session.execute(
            select(PaperFolder, func.coalesce(direct.c.paper_count, 0))
            .outerjoin(direct, direct.c.folder_id == PaperFolder.id)
            .where(PaperFolder.tenant_id == tenant_id)
            .order_by(PaperFolder.created_at, PaperFolder.id)
        )
    ).all()
    folders = [(folder, int(count)) for folder, count in folder_rows]

    question_count, score_total, assignment_count = _summary_columns(tenant_id)
    paper_rows = (
        await session.execute(
            select(Paper, question_count, score_total, assignment_count)
            .where(Paper.tenant_id == tenant_id)
            .order_by(Paper.updated_at.desc(), Paper.id)
        )
    ).all()
    papers = [
        LibrarySummary(
            paper=paper,
            question_count=int(count),
            total_score=_as_decimal(total),
            assignment_count=int(assignments),
        )
        for paper, count, total, assignments in paper_rows
    ]
    return folders, papers


async def summarize(session: AsyncSession, *, tenant_id: UUID, paper: Paper) -> LibrarySummary:
    """一份试卷的摘要（``PATCH``/复制的回执）。一条查询。"""
    question_count, score_total, assignment_count = _summary_columns(tenant_id)
    count, total, assignments = (
        await session.execute(
            select(question_count, score_total, assignment_count).where(
                Paper.tenant_id == tenant_id, Paper.id == paper.id
            )
        )
    ).one()
    return LibrarySummary(
        paper=paper,
        question_count=int(count),
        total_score=_as_decimal(total),
        assignment_count=int(assignments),
    )


async def load_paper(
    session: AsyncSession, *, tenant_id: UUID, paper_id: UUID, for_update: bool = False
) -> PaperRecord:
    """试卷 + 条目（``position`` 升序）。不存在 / 跨租户 → ``NotFoundError``。

    ``for_update``：保存前锁住试卷行，两个并发的整表替换串行化（SQLite 编译时静默丢弃）。两条查询都
    ``populate_existing``——``write_items`` 用 Core 语句删改条目，同一 session 里再读时不能拿到身份映射
    里的旧对象。
    """
    stmt = (
        select(Paper)
        .where(Paper.tenant_id == tenant_id, Paper.id == paper_id)
        .execution_options(populate_existing=True)
    )
    if for_update:
        stmt = stmt.with_for_update()
    paper = (await session.execute(stmt)).scalar_one_or_none()
    if paper is None:
        raise NotFoundError()
    items = (
        await session.execute(
            select(PaperItem)
            .where(PaperItem.tenant_id == tenant_id, PaperItem.paper_id == paper_id)
            .order_by(PaperItem.position)
            .execution_options(populate_existing=True)
        )
    ).scalars()
    return PaperRecord(paper=paper, items=list(items))


async def get_folder(session: AsyncSession, *, tenant_id: UUID, folder_id: UUID) -> PaperFolder:
    """本租户的试卷文件夹；不存在 / 跨租户 → ``NotFoundError``。"""
    folder = (
        await session.execute(
            select(PaperFolder).where(PaperFolder.tenant_id == tenant_id, PaperFolder.id == folder_id)
        )
    ).scalar_one_or_none()
    if folder is None:
        raise NotFoundError()
    return folder


def _bank_card_conditions(tenant_id: UUID, user_id: UUID | None) -> list[ColumnElement[bool]]:
    """调用方此刻能**新加入**试卷的题：可见（A5）+ 在题库里 + 调用方的卡片。"""
    return [
        question_visible_condition(tenant_id, user_id),
        in_bank_condition(),
        visible_card_condition(tenant_id, user_id),
    ]


def _card_expression(tenant_id: UUID, user_id: UUID | None) -> ColumnElement[bool]:
    return case((and_(*_bank_card_conditions(tenant_id, user_id)), literal(True)), else_=literal(False))


async def check_question_availability(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    user_id: UUID | None,
    question_ids: Sequence[UUID],
    keep: Collection[UUID],
) -> dict[UUID, UUID | None]:
    """``{question_id: material_id}``。不在 ``keep`` 里又不是调用方的题库卡片的（含不存在、别的租户的、同校
    别的
    老师的私人题、平台里没公开或已下架的）→ ``PaperQuestionUnavailableError(extra={"questionIds": [...]})``，
    按请求顺序列出。一条查询。

    ``keep``（本卷已保存的题）只要求题属于本租户或平台租户（R5：已进卷的公共题下架后原样保留），不看可见性。
    """
    if not question_ids:
        return {}
    rows = (
        await session.execute(
            select(Question.id, Question.material_id, _card_expression(tenant_id, user_id))
            .join(Document, Document.id == Question.document_id)
            .where(
                Question.tenant_id.in_(readable_tenant_ids(tenant_id)),
                Question.id.in_(list(dict.fromkeys(question_ids))),
            )
        )
    ).all()
    found = {question_id: (material_id, bool(is_card)) for question_id, material_id, is_card in rows}
    unavailable = [
        question_id
        for question_id in dict.fromkeys(question_ids)
        if question_id not in found or (question_id not in keep and not found[question_id][1])
    ]
    if unavailable:
        raise PaperQuestionUnavailableError(question_ids=[str(question_id) for question_id in unavailable])
    return {question_id: found[question_id][0] for question_id in question_ids}


async def in_bank_question_ids(
    session: AsyncSession, *, tenant_id: UUID, user_id: UUID | None, question_ids: Sequence[UUID]
) -> set[UUID]:
    """``question_ids`` 里此刻仍是调用方题库卡片的那些（``PaperItemOut.inBank``：能不能再次选入）。一条查询
    。"""
    if not question_ids:
        return set()
    rows = await session.execute(
        select(Question.id)
        .join(Document, Document.id == Question.document_id)
        .where(Question.id.in_(list(question_ids)), *_bank_card_conditions(tenant_id, user_id))
    )
    return set(rows.scalars())


async def write_items(
    session: AsyncSession, *, tenant_id: UUID, paper_id: UUID, items: Sequence[ItemSpec]
) -> None:
    """整表替换：先删本卷全部条目，再按下标写 ``position``（0 起）。"""
    await session.execute(
        delete(PaperItem)
        .where(PaperItem.tenant_id == tenant_id, PaperItem.paper_id == paper_id)
        .execution_options(synchronize_session=False)
    )
    if items:
        await session.execute(
            insert(PaperItem),
            [
                {
                    "tenant_id": tenant_id,
                    "paper_id": paper_id,
                    "question_id": item.question_id,
                    "position": position,
                    "score": item.score,
                    "section_id": item.section_id,
                }
                for position, item in enumerate(items)
            ],
        )


async def _assignment_count(session: AsyncSession, *, tenant_id: UUID, paper_id: UUID) -> int:
    return int(
        (
            await session.execute(
                select(func.count())
                .select_from(Assignment)
                .where(Assignment.tenant_id == tenant_id, Assignment.paper_id == paper_id)
            )
        ).scalar_one()
    )


async def delete_paper(session: AsyncSession, *, tenant_id: UUID, paper_id: UUID) -> None:
    """已布置（被 ``assignments`` 引用）→ ``PaperAssignedError``；否则删除，条目由外键级联删掉。

    删除放在 SAVEPOINT 里：并发布置让 RESTRICT 生效时 PostgreSQL 会中止当前事务，回滚到 SAVEPOINT
    之后再抛类型化错误，session 仍然可用。
    """
    await load_paper(session, tenant_id=tenant_id, paper_id=paper_id)
    if await _assignment_count(session, tenant_id=tenant_id, paper_id=paper_id):
        raise PaperAssignedError()
    nested = await session.begin_nested()
    try:
        await session.execute(
            delete(Paper)
            .where(Paper.tenant_id == tenant_id, Paper.id == paper_id)
            .execution_options(synchronize_session=False)
        )
    except IntegrityError as exc:
        await nested.rollback()
        raise PaperAssignedError() from exc
    await nested.commit()


def copy_title(title: str) -> str:
    """``{原标题}（副本）``，超过 120 字时先截原标题（R23）。"""
    return title[: MAX_TITLE_LENGTH - len(COPY_SUFFIX)] + COPY_SUFFIX


async def copy_paper(
    session: AsyncSession, *, tenant_id: UUID, user_id: UUID | None, paper_id: UUID
) -> Paper:
    """复制一份（R23）：同文件夹，设置与条目原样复制（快照，不做题库卡片 / 入库状态校验）。

    终审 M2（R5「只有**新加入**要过可见性」）：副本是一份新卷，里面的每道题对调用方都是新加入——已下架的平台
    公共题、已取消共享的同校题不能借复制带进新卷（否则 ``files_acl`` 会按「已被引用」继续放行它们的图）。
    有任何一道此刻对调用方不可见 → ``PaperQuestionUnavailableError(extra={"questionIds": [...]})``（与保存试卷
    同一个 422），按条目顺序列出，不建副本。原卷不受影响，照常打开 / 打印。
    """
    record = await load_paper(session, tenant_id=tenant_id, paper_id=paper_id)
    source = record.paper
    if record.items:
        item_ids = list(dict.fromkeys(item.question_id for item in record.items))
        visible = set(
            (
                await session.execute(
                    select(Question.id).where(
                        Question.id.in_(item_ids), question_visible_condition(tenant_id, user_id)
                    )
                )
            ).scalars()
        )
        unavailable = [question_id for question_id in item_ids if question_id not in visible]
        if unavailable:
            raise PaperQuestionUnavailableError(
                question_ids=[str(question_id) for question_id in unavailable]
            )
    paper = Paper(
        tenant_id=tenant_id,
        title=copy_title(source.title),
        subtitle=source.subtitle,
        settings=copy.deepcopy(source.settings),
        folder_id=source.folder_id,
        created_by=user_id,
    )
    session.add(paper)
    await session.flush()
    if record.items:
        await session.execute(
            insert(PaperItem),
            [
                {
                    "tenant_id": tenant_id,
                    "paper_id": paper.id,
                    "question_id": item.question_id,
                    "position": item.position,
                    "score": item.score,
                    "section_id": item.section_id,
                }
                for item in record.items
            ],
        )
    return paper


__all__ = [
    "COPY_SUFFIX",
    "FALLBACK_STAGE",
    "FALLBACK_SUBJECT",
    "LibrarySummary",
    "PaperRecord",
    "check_question_availability",
    "copy_paper",
    "copy_title",
    "delete_paper",
    "get_folder",
    "in_bank_question_ids",
    "load_library",
    "load_paper",
    "paper_settings",
    "summarize",
    "write_items",
]
