"""作业交后重练的数据库读写（docs/plan/13c，T3）。

一次重练就是一条 ``practice_sessions`` 行（``mode = assignment_retry``、``assignment_id`` 指向作业），
判题、错题、自判两轮交卷全部复用自主练习（``practice_repository``）。本模块只加三件事：

1. **出题**（``open_or_resume``）：原题 = 作业的题目；换题 = 每题一个替换题（``retry.pick_swaps``）。
   每道题的来龙去脉记在 ``filters_json.items``（``position / questionId / originalQuestionId / origin``），
   教师端按原题位置汇总靠它。
2. **读题**（``load_retry_snapshots``）：原题读作业快照（布置时冻结，不受「学校可见」限制，老师的私人题
   也能重练）；换题读题库，并且必须仍在这名学生的练习可见集合里（学生端）。教师端读题不做可见性限制。
3. **教师端只读视图**：汇总、单个学生、每题正确率——不受答案公布策略限制。
"""

from __future__ import annotations

import random
from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import Any
from uuid import UUID

from sqlalchemy import ColumnElement, and_, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.bank.visibility import readable_tenant_ids
from jianti_adapters.db.models.bank import Question, QuestionTag, Tag
from jianti_adapters.db.models.teaching import (
    Assignment,
    AssignmentItem,
    PracticeSession,
    Student,
    Submission,
)
from jianti_adapters.teaching.answers_repository import MySubmission, aware
from jianti_adapters.teaching.practice_repository import (
    _pool_from,
    _tag_condition,
    practicable_question_ids,
    practice_pool_conditions,
    session_question_ids,
)
from jianti_adapters.teaching.question_snapshots import load_question_snapshots
from jianti_core.errors import NotFoundError, RetryUnavailableError
from jianti_domains.enums import PracticeMode, RetryQuestionMode
from jianti_domains.teaching.retry import QuestionRef, UnlockState, pick_swaps, retry_score, unlock_state

#: 记录页 / 教师端最多列多少次重练（最近的在前）。
RETRY_HISTORY_LIMIT = 50
#: 换题候选最多取多少道（够挑，也免得一个大题库把内存吃满）。
_CANDIDATE_LIMIT = 2000


def state_for(record: MySubmission, now: datetime) -> UnlockState:
    """这名学生对这份作业现在能不能重练（R2/R6）。读时计算。"""
    assignment = record.assignment
    return unlock_state(
        enabled=assignment.retry_enabled,
        status=record.submission.status,
        policy=assignment.retry_reveal,
        due_at=aware(assignment.due_at),
        now=now,
    )


def ensure_unlocked(state: UnlockState) -> None:
    if not state.unlocked:
        reveal_at = None if state.reveal_at is None else state.reveal_at.isoformat()
        raise RetryUnavailableError(reason=state.reason, reveal_at=reveal_at)


# ── 出题 ─────────────────────────────────────────────────────────────────────


async def _assignment_items(
    session: AsyncSession, *, tenant_id: UUID, assignment_id: UUID
) -> list[AssignmentItem]:
    rows = await session.execute(
        select(AssignmentItem)
        .where(AssignmentItem.tenant_id == tenant_id, AssignmentItem.assignment_id == assignment_id)
        .order_by(AssignmentItem.position)
    )
    return list(rows.scalars())


async def record_for_assignment(
    session: AsyncSession, *, tenant_id: UUID, student_id: UUID, assignment_id: UUID
) -> MySubmission:
    """这名学生在这份作业的提交（重练会话反查用）；没有 ``NotFoundError``。"""
    row = (
        await session.execute(
            select(Submission, Assignment)
            .join(Assignment, Assignment.id == Submission.assignment_id)
            .where(
                Submission.tenant_id == tenant_id,
                Submission.student_id == student_id,
                Submission.assignment_id == assignment_id,
            )
        )
    ).first()
    if row is None:
        raise NotFoundError()
    return MySubmission(submission=row[0], assignment=row[1])


async def find_open_attempt(
    session: AsyncSession, *, tenant_id: UUID, student_id: UUID, assignment_id: UUID
) -> PracticeSession | None:
    """还没结束的那次重练（最近开的一条）。"""
    return (
        await session.execute(
            select(PracticeSession)
            .where(
                PracticeSession.tenant_id == tenant_id,
                PracticeSession.student_id == student_id,
                PracticeSession.assignment_id == assignment_id,
                PracticeSession.mode == PracticeMode.ASSIGNMENT_RETRY,
                PracticeSession.finished_at.is_(None),
            )
            .order_by(PracticeSession.started_at.desc(), PracticeSession.id.desc())
            .limit(1)
        )
    ).scalar_one_or_none()


async def _seen_swaps(
    session: AsyncSession, *, tenant_id: UUID, student_id: UUID, assignment_id: UUID
) -> set[UUID]:
    """这名学生在这份作业的历次重练里见过的替换题（换题时优先避开）。"""
    rows = await session.execute(
        select(PracticeSession.filters_json).where(
            PracticeSession.tenant_id == tenant_id,
            PracticeSession.student_id == student_id,
            PracticeSession.assignment_id == assignment_id,
            PracticeSession.mode == PracticeMode.ASSIGNMENT_RETRY,
        )
    )
    seen: set[UUID] = set()
    for (filters,) in rows.all():
        for item in (filters or {}).get("items", ()):
            if item.get("origin") == "swapped":
                seen.add(UUID(str(item["questionId"])))
    return seen


async def _tags_of(
    session: AsyncSession, *, tenant_id: UUID, question_ids: Sequence[UUID]
) -> dict[UUID, frozenset[str]]:
    if not question_ids:
        return {}
    rows = await session.execute(
        select(QuestionTag.question_id, Tag.name)
        .join(Tag, Tag.id == QuestionTag.tag_id)
        .where(
            QuestionTag.tenant_id.in_(readable_tenant_ids(tenant_id)),
            Tag.tenant_id == QuestionTag.tenant_id,
            QuestionTag.question_id.in_(list(question_ids)),
        )
    )
    tags: dict[UUID, set[str]] = defaultdict(set)
    for question_id, name in rows.all():
        tags[question_id].add(name)
    return {question_id: frozenset(names) for question_id, names in tags.items()}


async def _swap_picks(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    student_id: UUID,
    assignment_id: UUID,
    items: Sequence[AssignmentItem],
    rng: random.Random,
) -> list[tuple[UUID, UUID, bool]]:
    """``(原题 id, 出的题 id, 是否换了)``，与 ``items`` 同序。"""
    original_ids = [item.question_id for item in items]
    original_tags = await _tags_of(session, tenant_id=tenant_id, question_ids=original_ids)
    originals = [
        QuestionRef(
            item.question_id,
            str(item.snapshot.get("type", "")),
            original_tags.get(item.question_id, frozenset()),
        )
        for item in items
    ]
    all_tags = sorted({tag for ref in originals for tag in ref.tags})
    types = sorted({ref.type for ref in originals if ref.type})

    relation: ColumnElement[bool] = Question.parent_question_id.in_(original_ids)
    if all_tags:
        relation = or_(relation, _tag_condition(all_tags))
    rows = await session.execute(
        _pool_from(select(Question.id, Question.type, Question.parent_question_id))
        .where(
            *practice_pool_conditions(tenant_id, student_id),
            Question.id.notin_(original_ids),
            Question.type.in_(types),
            relation,
        )
        .limit(_CANDIDATE_LIMIT)
    )
    found = rows.all()
    candidate_tags = await _tags_of(session, tenant_id=tenant_id, question_ids=[row[0] for row in found])
    candidates = [
        QuestionRef(row[0], str(row[1]), candidate_tags.get(row[0], frozenset()), row[2]) for row in found
    ]
    used = await _seen_swaps(session, tenant_id=tenant_id, student_id=student_id, assignment_id=assignment_id)
    return [
        (pick.original_id, pick.question_id, pick.swapped)
        for pick in pick_swaps(originals, candidates, used, rng)
    ]


async def open_or_resume(
    session: AsyncSession,
    *,
    record: MySubmission,
    now: datetime,
    rng: random.Random | None = None,
) -> PracticeSession:
    """开一次新的重练；已有没结束的就续做那一次。调用方已锁提交行、已检查解锁。"""
    submission, assignment = record.submission, record.assignment
    tenant_id, student_id = submission.tenant_id, submission.student_id
    existing = await find_open_attempt(
        session, tenant_id=tenant_id, student_id=student_id, assignment_id=assignment.id
    )
    if existing is not None:
        return existing

    items = await _assignment_items(session, tenant_id=tenant_id, assignment_id=assignment.id)
    if assignment.retry_question_mode is RetryQuestionMode.SWAP:
        picks = await _swap_picks(
            session,
            tenant_id=tenant_id,
            student_id=student_id,
            assignment_id=assignment.id,
            items=items,
            rng=rng or random.Random(),  # noqa: S311 —— 选题随机，非密码学用途,
        )
    else:
        picks = [(item.question_id, item.question_id, False) for item in items]

    meta = [
        {
            "position": position,
            "questionId": str(question_id),
            "originalQuestionId": str(original_id),
            "origin": "swapped" if swapped else "original",
        }
        for position, (original_id, question_id, swapped) in enumerate(picks)
    ]
    row = PracticeSession(
        tenant_id=tenant_id,
        student_id=student_id,
        mode=PracticeMode.ASSIGNMENT_RETRY,
        assignment_id=assignment.id,
        filters_json={
            "assignmentId": str(assignment.id),
            "submissionId": str(submission.id),
            "questionMode": assignment.retry_question_mode.value,
            "items": meta,
        },
        question_ids=[str(question_id) for _, question_id, _ in picks],
        started_at=now,
    )
    session.add(row)
    await session.flush()
    return row


# ── 读题 ─────────────────────────────────────────────────────────────────────


async def load_retry_snapshots(
    session: AsyncSession, *, tenant_id: UUID, row: PracticeSession, enforce_visible: bool
) -> list[tuple[UUID, dict[str, Any]]]:
    """重练会话的题目快照，按出题顺序，题号按位置重排。

    原题（``origin = original``）读作业快照；换题读题库。``enforce_visible``（学生端）时换题必须仍在这名学生的
    练习可见集合里，不在的跳过；教师端不限。
    """
    ids = session_question_ids(row)
    if not ids or row.assignment_id is None:
        return []
    items = {
        item.question_id: item
        for item in await _assignment_items(session, tenant_id=tenant_id, assignment_id=row.assignment_id)
    }
    from_bank = [question_id for question_id in ids if question_id not in items]
    if from_bank and enforce_visible:
        visible = await practicable_question_ids(
            session, tenant_id=tenant_id, student_id=row.student_id, question_ids=from_bank
        )
        from_bank = [question_id for question_id in from_bank if question_id in visible]
    banked = dict(await load_question_snapshots(session, tenant_id=tenant_id, question_ids=from_bank))

    result: list[tuple[UUID, dict[str, Any]]] = []
    for question_id in ids:
        if question_id in items:
            snapshot = dict(items[question_id].snapshot)
        elif question_id in banked:
            snapshot = dict(banked[question_id])
        else:
            continue
        snapshot["number"] = str(len(result) + 1)
        result.append((question_id, snapshot))
    return result


# ── 学生端记录页 ─────────────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class AttemptSummary:
    id: UUID
    started_at: datetime
    finished_at: datetime | None
    correct: int
    total: int


def summarize(row: PracticeSession) -> AttemptSummary:
    correct, total = retry_score(row.results or ())
    if row.results is None:
        total = len(session_question_ids(row))
    return AttemptSummary(row.id, row.started_at, row.finished_at, correct, total)


async def list_attempts(
    session: AsyncSession, *, tenant_id: UUID, student_id: UUID, assignment_id: UUID
) -> list[PracticeSession]:
    rows = await session.execute(
        select(PracticeSession)
        .where(
            PracticeSession.tenant_id == tenant_id,
            PracticeSession.student_id == student_id,
            PracticeSession.assignment_id == assignment_id,
            PracticeSession.mode == PracticeMode.ASSIGNMENT_RETRY,
        )
        .order_by(PracticeSession.started_at.desc(), PracticeSession.id.desc())
        .limit(RETRY_HISTORY_LIMIT)
    )
    return list(rows.scalars())


# ── 教师端只读视图 ───────────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class StudentRetryRow:
    student_id: UUID
    name: str
    class_id: UUID
    attempts: int
    last_at: datetime | None
    latest: tuple[int, int] | None
    best: tuple[int, int] | None


async def _finished_sessions(
    session: AsyncSession, *, tenant_id: UUID, assignment_id: UUID, student_ids: Sequence[UUID] | None = None
) -> list[PracticeSession]:
    stmt = select(PracticeSession).where(
        PracticeSession.tenant_id == tenant_id,
        PracticeSession.assignment_id == assignment_id,
        PracticeSession.mode == PracticeMode.ASSIGNMENT_RETRY,
        PracticeSession.finished_at.is_not(None),
    )
    if student_ids is not None:
        stmt = stmt.where(PracticeSession.student_id.in_(list(student_ids)))
    rows = await session.execute(stmt.order_by(PracticeSession.finished_at, PracticeSession.id))
    return list(rows.scalars())


async def teacher_summary(
    session: AsyncSession, *, tenant_id: UUID, assignment_id: UUID, class_ids: Sequence[UUID]
) -> list[StudentRetryRow]:
    """范围内（``class_ids`` 里的班）每名学生一行；没重练过的 ``attempts = 0``。按班、姓名排序。"""
    people = (
        await session.execute(
            select(Student.id, Student.name, Submission.class_id)
            .join(
                Submission,
                and_(Submission.student_id == Student.id, Submission.tenant_id == Student.tenant_id),
            )
            .where(
                Submission.tenant_id == tenant_id,
                Submission.assignment_id == assignment_id,
                Submission.class_id.in_(list(class_ids)),
            )
            .order_by(Submission.class_id, Student.name, Student.id)
        )
    ).all()
    sessions = await _finished_sessions(
        session, tenant_id=tenant_id, assignment_id=assignment_id, student_ids=[p[0] for p in people]
    )
    by_student: dict[UUID, list[PracticeSession]] = defaultdict(list)
    for row in sessions:
        by_student[row.student_id].append(row)
    out: list[StudentRetryRow] = []
    for student_id, name, class_id in people:
        rows = by_student.get(student_id, [])
        scores = [retry_score(r.results or ()) for r in rows]
        best = max(scores, key=lambda s: (s[0] / s[1] if s[1] else 0, s[0]), default=None)
        out.append(
            StudentRetryRow(
                student_id=student_id,
                name=name,
                class_id=class_id,
                attempts=len(rows),
                last_at=rows[-1].finished_at if rows else None,
                latest=scores[-1] if scores else None,
                best=best,
            )
        )
    return out


async def teacher_student_attempts(
    session: AsyncSession, *, tenant_id: UUID, assignment_id: UUID, student_id: UUID
) -> list[PracticeSession]:
    """某名学生在这份作业的全部重练（含没交完的），最近的在前。调用方先确认这名学生在教师范围内。"""
    return await list_attempts(
        session, tenant_id=tenant_id, student_id=student_id, assignment_id=assignment_id
    )


async def in_scope_student(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    assignment_id: UUID,
    student_id: UUID,
    class_ids: Sequence[UUID],
) -> Student:
    """学生在这份作业的范围内班级里有提交，否则 ``NotFoundError``。"""
    found = (
        await session.execute(
            select(Student)
            .join(
                Submission,
                and_(Submission.student_id == Student.id, Submission.tenant_id == Student.tenant_id),
            )
            .where(
                Student.id == student_id,
                Submission.tenant_id == tenant_id,
                Submission.assignment_id == assignment_id,
                Submission.class_id.in_(list(class_ids)),
            )
        )
    ).scalar_one_or_none()
    if found is None:
        raise NotFoundError()
    return found


@dataclass(frozen=True, slots=True)
class QuestionRetryStat:
    position: int
    question_id: UUID
    attempted: int
    correct: int
    swapped: int


async def teacher_question_stats(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    assignment: Assignment,
    class_ids: Sequence[UUID],
) -> list[QuestionRetryStat]:
    """每道原题在范围内学生的重练里的答题数与答对数（按原题位置汇总；换题算在原位置上）。"""
    items = await _assignment_items(session, tenant_id=tenant_id, assignment_id=assignment.id)
    in_scope = {
        row[0]
        for row in (
            await session.execute(
                select(Submission.student_id).where(
                    Submission.tenant_id == tenant_id,
                    Submission.assignment_id == assignment.id,
                    Submission.class_id.in_(list(class_ids)),
                )
            )
        ).all()
    }
    attempted: dict[UUID, int] = defaultdict(int)
    correct: dict[UUID, int] = defaultdict(int)
    swapped: dict[UUID, int] = defaultdict(int)
    for row in await _finished_sessions(
        session, tenant_id=tenant_id, assignment_id=assignment.id, student_ids=list(in_scope)
    ):
        results = {str(r.get("questionId")): r for r in row.results or ()}
        for meta in (row.filters_json or {}).get("items", ()):
            original = UUID(str(meta["originalQuestionId"]))
            result = results.get(str(meta["questionId"]))
            if result is None or result.get("correct") is None:
                continue
            attempted[original] += 1
            correct[original] += 1 if result["correct"] else 0
            swapped[original] += 1 if meta.get("origin") == "swapped" else 0
    return [
        QuestionRetryStat(
            position=item.position,
            question_id=item.question_id,
            attempted=attempted[item.question_id],
            correct=correct[item.question_id],
            swapped=swapped[item.question_id],
        )
        for item in items
    ]


__all__ = [
    "RETRY_HISTORY_LIMIT",
    "AttemptSummary",
    "QuestionRetryStat",
    "StudentRetryRow",
    "ensure_unlocked",
    "find_open_attempt",
    "in_scope_student",
    "list_attempts",
    "load_retry_snapshots",
    "open_or_resume",
    "record_for_assignment",
    "state_for",
    "summarize",
    "teacher_question_stats",
    "teacher_student_attempts",
    "teacher_summary",
]
