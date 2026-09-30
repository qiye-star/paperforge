"""自主练习的数据库读写（docs/plan/13 R14/R15，Task 8）。

**练习可见集合**（``practice_pool_conditions``，隔离的唯一一处定义）——一道题能进练习，当且仅当：

1. 本租户 ``visibility = school``（校本库）∪ 平台租户 ``visibility = public``（公共题库，docs/plan/14 A5）——
   ``jianti_adapters.bank.visibility.shared_visible_condition``；某位教师的私人题永远不进（规格 §7.2），学生
   自己
   不会有创建的题，所以不走「自己创建」那一支；
2. 有标准答案：``answer_status = present`` 且答案去掉首尾空白后非空（只有空格的答案等于没有）；
3. 题型 ∈ 单选 / 多选 / 填空（解答题没有自动给分就没有即时反馈）；
4. 已入库：``in_bank_condition``（题 ``approved`` + 文档 ``complete``）且 ``visible_card_condition``
   （合并组每组只出一道：主版本进池就是它，否则组内进池的成员里 id 最小的）——与题库检索同一份谓词；
5. **不在这名学生任何一份未发布作业里**（终审 A-I1）：该学生的提交里只要有一份 ``status ≠ published``，
   那份作业 ``assignment_items`` 里的题就不进练习。练习交卷会返回标准答案与解析——不排除的话，学生开一次
   「按知识点」、交一份空白卷，就拿到了自己正在做（或已交、还没发布成绩）的作业的答案。成绩发布之后答案本来
   就公开了，这道题随即回到练习里。所以练习可见集合是**按学生**的，不是按租户的。

出题（三种模式）、``MistakeOut.practicable``、选项统计、以及出题之后的每一次读题 / 交卷都过这组条件：
教师出题之后把题改回私人 / 待审核，已开的练习里这道题也随即消失（不显示、不判分）。

学科 / 学段用**严格**口径（``strict_scope_conditions``，同智能补齐）：学科严格等于
``COALESCE(节学科, 文档学科)``、年级非空且属于学段——替学生挑题宁缺毋滥。随机取题
``ORDER BY random()``（PostgreSQL / SQLite 同名函数）。

**交卷分两轮**（R14 的自判）：规则判不出来的题（填空归一化不等）第一轮返回 ``needsSelfJudge`` 与标准答案，
会话保持未结束；学生看着标准答案再交一次、只补 ``selfJudgedCorrect``——已判定的题与所有作答内容在第一轮就
锁定，第二轮改选项不算数。每道题只在它**第一次判定**的那一轮进错题本（``source = practice``），不会重复计入。
没有待自判的题时会话结束（``finished_at``、``score``），再交 409 ``resource_not_writable``。练习不写任何
``submission_scores``。
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal
from typing import Any, Final
from uuid import UUID

from sqlalchemy import ColumnElement, Select, and_, distinct, exists, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.bank.question_groups import in_bank_condition
from jianti_adapters.bank.search_repository import question_subject, strict_scope_conditions
from jianti_adapters.bank.visibility import shared_visible_condition, visible_card_condition
from jianti_adapters.db.models.bank import Question, QuestionTag, Tag
from jianti_adapters.db.models.ingestion import Document, DocumentSection
from jianti_adapters.db.models.teaching import AssignmentItem, MistakeBook, PracticeSession, Submission
from jianti_adapters.teaching.mistakes_repository import apply_mistake_outcomes
from jianti_adapters.teaching.question_snapshots import load_question_snapshots
from jianti_core.errors import NotFoundError, ResourceNotWritableError, ValidationError
from jianti_domains.bank.search import GradePatterns, stage_grade_patterns
from jianti_domains.enums import (
    AnswerStatus,
    MistakeSource,
    PracticeMode,
    QuestionType,
    SubmissionStatus,
)
from jianti_domains.taxonomy import EDUCATION_STAGES, EducationStage
from jianti_domains.teaching.practice import PRACTICE_QUESTION_TYPES, judge_practice_answer, practice_score

#: ``listMyPractice`` 最多返回多少条（最近的在前）。契约是不分页的数组，给个上限免得列表随时间无限变长。
PRACTICE_HISTORY_LIMIT: Final = 100

_FULL: Final = Decimal(1)
_ZERO: Final = Decimal(0)


# ── 练习可见集合 ──────────────────────────────────────────────────────────────


def _in_unpublished_assignment(tenant_id: UUID, student_id: UUID) -> ColumnElement[bool]:
    """这道题出现在该学生某份未发布（``status ≠ published``）提交所属作业的 ``assignment_items`` 里。

    按提交判而不是按作业判：同一份作业里别的学生已发布、我没发布，对我仍然要藏。
    """
    return exists(
        select(AssignmentItem.question_id)
        .join(
            Submission,
            and_(
                Submission.assignment_id == AssignmentItem.assignment_id,
                Submission.tenant_id == AssignmentItem.tenant_id,
            ),
        )
        .where(
            AssignmentItem.tenant_id == tenant_id,
            AssignmentItem.question_id == Question.id,
            Submission.student_id == student_id,
            Submission.status != SubmissionStatus.PUBLISHED,
        )
    )


def practice_pool_conditions(tenant_id: UUID, student_id: UUID) -> list[ColumnElement[bool]]:
    """R14 的条件 + 终审 A-I1 的按学生排除（见模块 docstring）。

    调用方负责 join ``documents``（``_pool_from``）。

    ``student_id`` 是必填的：练习可见集合按学生算，没有「不带学生」的版本可用。
    """
    return [
        shared_visible_condition(tenant_id),
        Question.answer_status == AnswerStatus.PRESENT,
        func.trim(Question.answer) != "",
        Question.type.in_(sorted(PRACTICE_QUESTION_TYPES)),
        in_bank_condition(),
        visible_card_condition(tenant_id, None, shared_only=True),
        ~_in_unpublished_assignment(tenant_id, student_id),
    ]


def _pool_from[T: tuple[Any, ...]](stmt: Select[T]) -> Select[T]:
    """``questions ⋈ documents ⋈ document_sections``（节是 NOT NULL 外键，内连接不丢行；学科要用节学科）。

    显式 ``select_from(Question)``：选择列可能只来自节 / 文档 / 标签，不写的话 FROM 会从它们起头、再 join
    一次撞名。
    """
    return (
        stmt.select_from(Question)
        .join(Document, and_(Document.id == Question.document_id, Document.tenant_id == Question.tenant_id))
        .join(DocumentSection, DocumentSection.id == Question.section_id)
    )


def _tag_condition(tags: Sequence[str]) -> ColumnElement[bool]:
    """带有任一给定标签（按 ``tags.name``，R14「按知识点」）。标签行与题目同租户（平台公共题的标签在平台租户
    ）。"""
    return exists(
        select(QuestionTag.question_id)
        .join(Tag, Tag.id == QuestionTag.tag_id)
        .where(
            QuestionTag.tenant_id == Question.tenant_id,
            QuestionTag.question_id == Question.id,
            Tag.tenant_id == Question.tenant_id,
            Tag.name.in_(list(tags)),
        )
    )


@dataclass(frozen=True, slots=True)
class PracticeFilters:
    tags: tuple[str, ...] = ()
    subject: str | None = None
    stage: EducationStage | None = None


def _filter_conditions(filters: PracticeFilters) -> list[ColumnElement[bool]]:
    conditions = strict_scope_conditions(subject=filters.subject, stage=filters.stage)
    if filters.tags:
        conditions.append(_tag_condition(filters.tags))
    return conditions


async def draw_questions(
    session: AsyncSession, *, tenant_id: UUID, student_id: UUID, filters: PracticeFilters, limit: int
) -> list[UUID]:
    """``by_tag`` / ``random``：从该学生的练习可见集合里按筛选随机取至多 ``limit`` 道。一条查询。"""
    rows = await session.execute(
        _pool_from(select(Question.id))
        .where(*practice_pool_conditions(tenant_id, student_id), *_filter_conditions(filters))
        .order_by(func.random())
        .limit(limit)
    )
    return list(rows.scalars())


def _open_mistake_join(tenant_id: UUID, student_id: UUID) -> ColumnElement[bool]:
    return and_(
        MistakeBook.question_id == Question.id,
        MistakeBook.tenant_id == tenant_id,
        MistakeBook.student_id == student_id,
        MistakeBook.mastered_at.is_(None),
    )


async def draw_mistake_questions(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    student_id: UUID,
    filters: PracticeFilters,
    question_ids: Sequence[UUID] | None,
    limit: int,
) -> list[UUID]:
    """``by_mistake``：自己错题本里**未掌握**、且仍在练习可见集合里的题（规格 §7.2 的隔离优先
    ——来自教师私人题的错题只能在错题本里看）。

    带 ``question_ids``（错题本「重做」）时只保留其中满足条件的、按请求顺序，不看 ``limit``；否则随机取至多
    ``limit`` 道。一条查询。
    """
    stmt = (
        _pool_from(select(Question.id))
        .join(MistakeBook, _open_mistake_join(tenant_id, student_id))
        .where(*practice_pool_conditions(tenant_id, student_id), *_filter_conditions(filters))
    )
    if question_ids is not None:
        requested = list(dict.fromkeys(question_ids))
        found = set((await session.execute(stmt.where(Question.id.in_(requested)))).scalars())
        return [question_id for question_id in requested if question_id in found]
    rows = await session.execute(stmt.order_by(func.random()).limit(limit))
    return list(rows.scalars())


async def practicable_question_ids(
    session: AsyncSession, *, tenant_id: UUID, student_id: UUID, question_ids: Sequence[UUID]
) -> frozenset[UUID]:
    """这些题里哪些在该学生的练习可见集合里（``MistakeOut.practicable``、读题 / 交卷时的复核）。一条查询。"""
    ids = list(dict.fromkeys(question_ids))
    if not ids:
        return frozenset()
    rows = await session.execute(
        _pool_from(select(Question.id)).where(
            *practice_pool_conditions(tenant_id, student_id), Question.id.in_(ids)
        )
    )
    return frozenset(rows.scalars())


# ── 出题选项 ─────────────────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class PracticeOptions:
    #: ``(标签名, 练习可见的题数)``，题数降序、再按标签名码点序。
    tags: list[tuple[str, int]]
    #: 练习可见集合里出现过的学科（码点序）。
    subjects: list[str]
    #: 至少有一道练习可见的题落在其中的学段（按 ``EDUCATION_STAGES`` 的顺序）。
    stages: list[EducationStage]
    #: ``by_mistake`` 能出的题数：未掌握、且仍在练习可见集合里的错题。
    mistake_count: int


def _grade_in_stage(grade: str, patterns: GradePatterns) -> bool:
    """与 ``strict_scope_conditions`` 的 ``LIKE`` 同一判定（年级已保证非空）。"""
    if patterns.any_of and not any(part in grade for part in patterns.any_of):
        return False
    return not any(part in grade for part in patterns.none_of)


async def practice_options(session: AsyncSession, *, tenant_id: UUID, student_id: UUID) -> PracticeOptions:
    """出题页的选项。四条查询（标签计数、学科、年级、可练错题数），与题库大小无关。

    排序在 Python 里做（码点序），不交给数据库排序规则（同 ``search_repository`` 的 R12 说明）。
    """
    pool = practice_pool_conditions(tenant_id, student_id)
    tag_rows = await session.execute(
        _pool_from(select(Tag.name, func.count(distinct(Question.id))))
        .join(
            QuestionTag,
            and_(QuestionTag.question_id == Question.id, QuestionTag.tenant_id == Question.tenant_id),
        )
        .join(Tag, and_(Tag.id == QuestionTag.tag_id, Tag.tenant_id == Question.tenant_id))
        .where(*pool)
        .group_by(Tag.name)
    )
    tags = sorted(
        ((name, int(count)) for name, count in tag_rows.all()), key=lambda item: (-item[1], item[0])
    )

    subject = question_subject()
    subject_rows = await session.execute(_pool_from(select(distinct(subject))).where(*pool))
    subjects = sorted(value for value in subject_rows.scalars() if value)

    grade_rows = await session.execute(_pool_from(select(distinct(Document.grade))).where(*pool))
    grades = [value for value in grade_rows.scalars() if value]
    stages = [
        stage
        for stage in EDUCATION_STAGES
        if any(_grade_in_stage(grade, stage_grade_patterns(stage)) for grade in grades)
    ]

    mistake_count = (
        await session.execute(
            _pool_from(select(func.count(Question.id)))
            .join(MistakeBook, _open_mistake_join(tenant_id, student_id))
            .where(*pool)
        )
    ).scalar_one()
    return PracticeOptions(tags=tags, subjects=subjects, stages=stages, mistake_count=int(mistake_count))


# ── 会话 ─────────────────────────────────────────────────────────────────────


async def create_session(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    student_id: UUID,
    mode: PracticeMode,
    filters_json: dict[str, Any],
    question_ids: Sequence[UUID],
    now: datetime,
) -> PracticeSession:
    row = PracticeSession(
        tenant_id=tenant_id,
        student_id=student_id,
        mode=mode,
        filters_json=filters_json,
        question_ids=[str(question_id) for question_id in question_ids],
        started_at=now,
    )
    session.add(row)
    await session.flush()
    return row


async def get_session(
    session: AsyncSession, *, tenant_id: UUID, student_id: UUID, session_id: UUID, lock: bool = False
) -> PracticeSession:
    """别的学生的 / 别的租户的 / 不存在 → ``NotFoundError``。

    ``lock=True``：交卷时锁住会话行，两次并发交卷串行。
    """
    stmt = select(PracticeSession).where(
        PracticeSession.id == session_id,
        PracticeSession.tenant_id == tenant_id,
        PracticeSession.student_id == student_id,
    )
    if lock:
        stmt = stmt.with_for_update()
    row = (await session.execute(stmt)).scalar_one_or_none()
    if row is None:
        raise NotFoundError()
    return row


async def list_sessions(session: AsyncSession, *, tenant_id: UUID, student_id: UUID) -> list[PracticeSession]:
    """最近开始的在前，至多 ``PRACTICE_HISTORY_LIMIT`` 条。"""
    rows = await session.execute(
        select(PracticeSession)
        .where(
            PracticeSession.tenant_id == tenant_id,
            PracticeSession.student_id == student_id,
            PracticeSession.mode != PracticeMode.ASSIGNMENT_RETRY,
        )
        .order_by(PracticeSession.started_at.desc(), PracticeSession.id.desc())
        .limit(PRACTICE_HISTORY_LIMIT)
    )
    return list(rows.scalars())


def session_question_ids(row: PracticeSession) -> list[UUID]:
    return [UUID(str(value)) for value in row.question_ids or ()]


async def load_session_snapshots(
    session: AsyncSession, *, tenant_id: UUID, row: PracticeSession
) -> list[tuple[UUID, dict[str, Any]]]:
    """会话里仍在（会话主人的）练习可见集合里的题的完整快照，按出题顺序（题号按留下的题重排）。

    出题之后才被布置进这名学生未发布作业的题也在这里消失（A-I1）：读题不显示、交卷不判、不返回答案。
    """
    if row.mode is PracticeMode.ASSIGNMENT_RETRY:
        # 13c：交后重练的题来源不同（原题读作业快照），读法在 retry_repository（惰性 import 避开循环）。
        from jianti_adapters.teaching.retry_repository import load_retry_snapshots

        return await load_retry_snapshots(session, tenant_id=tenant_id, row=row, enforce_visible=True)
    ids = session_question_ids(row)
    visible = await practicable_question_ids(
        session, tenant_id=tenant_id, student_id=row.student_id, question_ids=ids
    )
    return await load_question_snapshots(
        session,
        tenant_id=tenant_id,
        question_ids=[question_id for question_id in ids if question_id in visible],
    )


# ── 交卷 ─────────────────────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class PracticeAnswer:
    question_id: UUID
    choice_keys: tuple[str, ...] | None = None
    text: str | None = None
    self_judged_correct: bool | None = None


@dataclass(frozen=True, slots=True)
class PracticeOutcome:
    #: 全部判定之后才有；还有待自判的题时为 ``None``。
    score: Decimal | None
    #: ``{questionId, correct, needsSelfJudge, standardAnswer, analysis}``，出题顺序。
    items: list[dict[str, Any]]


def _validate_answers(
    answers: Sequence[PracticeAnswer], allowed: Sequence[UUID]
) -> dict[UUID, PracticeAnswer]:
    by_id: dict[UUID, PracticeAnswer] = {}
    allowed_set = set(allowed)
    for answer in answers:
        if answer.question_id not in allowed_set:
            raise ValidationError("这道题不在本次练习里", reason="unknown_question")
        if answer.question_id in by_id:
            raise ValidationError("同一道题只能作答一次", reason="duplicate_question")
        by_id[answer.question_id] = answer
    return by_id


async def submit_practice(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    student_id: UUID,
    session_id: UUID,
    answers: Sequence[PracticeAnswer],
    now: datetime,
) -> tuple[PracticeSession, PracticeOutcome]:
    """交一次卷（两轮规则见模块 docstring）。会话不属于本人 → 404；已结束 → 409 ``resource_not_writable``；
    作答里有不属于本次练习的题、或同一道题出现两次 → 422 ``validation_failed``。
    """
    row = await get_session(
        session, tenant_id=tenant_id, student_id=student_id, session_id=session_id, lock=True
    )
    if row.finished_at is not None:
        raise ResourceNotWritableError("这次练习已经交过了")
    incoming = _validate_answers(answers, session_question_ids(row))

    previous_results = {str(item["questionId"]): item for item in row.results or ()}
    previous_answers = {str(item["questionId"]): item for item in row.answers or ()}
    snapshots = await load_session_snapshots(session, tenant_id=tenant_id, row=row)

    results: list[dict[str, Any]] = []
    stored_answers: list[dict[str, Any]] = []
    newly_judged: list[tuple[UUID, Decimal, Decimal]] = []
    for question_id, snapshot in snapshots:
        key = str(question_id)
        previous = previous_results.get(key)
        request = incoming.get(question_id)
        if previous is not None and previous.get("correct") is not None:
            # 第一轮已经判定：结果与作答原样保留。
            results.append(previous)
            stored_answers.append(previous_answers.get(key) or {"questionId": key})
            continue
        if previous is not None:
            # 待自判：作答内容锁定为第一轮的，只收这一轮的自判。
            locked = previous_answers.get(key) or {}
            choice_keys = locked.get("choiceKeys")
            text = locked.get("text")
        else:
            choice_keys = list(request.choice_keys) if request and request.choice_keys is not None else None
            text = request.text if request else None
        self_judged = request.self_judged_correct if request else None

        judgement = judge_practice_answer(
            question_type=QuestionType(snapshot["type"]),
            standard_answer=snapshot.get("answer"),
            choice_keys=choice_keys,
            text=text,
            self_judged_correct=self_judged,
        )
        if judgement.correct is not None:
            newly_judged.append((question_id, _FULL if judgement.correct else _ZERO, _FULL))
        results.append(
            {
                "questionId": key,
                "correct": judgement.correct,
                "needsSelfJudge": judgement.needs_self_judge,
                "standardAnswer": snapshot.get("answer") or None,
                "analysis": snapshot.get("analysis") or None,
            }
        )
        stored_answers.append(
            {"questionId": key, "choiceKeys": choice_keys, "text": text, "selfJudgedCorrect": self_judged}
        )

    await apply_mistake_outcomes(
        session,
        tenant_id=tenant_id,
        student_id=student_id,
        outcomes=newly_judged,
        source=MistakeSource.PRACTICE,
        source_id=row.id,
        now=now,
    )
    # JSON 列整体换新列表（不原地改），ORM 才会发现变更。
    row.answers = stored_answers
    row.results = results
    score: Decimal | None = None
    if not any(item["correct"] is None for item in results):
        score = practice_score([item["correct"] for item in results])
        row.score = score
        row.finished_at = now
    await session.flush()
    return row, PracticeOutcome(score=score, items=results)


__all__ = [
    "PRACTICE_HISTORY_LIMIT",
    "PracticeAnswer",
    "PracticeFilters",
    "PracticeOptions",
    "PracticeOutcome",
    "create_session",
    "draw_mistake_questions",
    "draw_questions",
    "get_session",
    "list_sessions",
    "load_session_snapshots",
    "practicable_question_ids",
    "practice_options",
    "practice_pool_conditions",
    "session_question_ids",
    "submit_practice",
]
