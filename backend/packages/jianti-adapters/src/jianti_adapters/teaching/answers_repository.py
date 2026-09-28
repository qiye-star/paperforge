"""学生作答的数据库读写（docs/plan/13 Task 5，R1/R13/R17/R22）：我的作业、开始作答、保存草稿、按题附照片。

**学生数据隔离的第一道关在这里**：每一条读 / 写提交的查询都同时带 ``submissions.tenant_id`` 与
``submissions.student_id = 当前学生``（当前学生由 ``students.require_current_student`` 按
``students.user_id = ctx.user_id`` 解析，R17）——别人的提交与不存在的提交走同一个 ``NotFoundError``（404），
不给探测者留信息差。

写路径（保存草稿、附 / 删照片）先 ``SELECT … FOR UPDATE`` 锁住提交行再判可写（``ensure_student_can_write``：
关闭 → 过期 → 状态），与提交（``submission_service.submit_submission``）在同一把行锁上串行——草稿不会在
「已判完客观题」之后才悄悄落进来。SQLite（api 测试）忽略 ``FOR UPDATE``，并发语义只在集成测试里验证。

作答内容只存「有内容」的题：选项 / 文字 / 照片全空的题不建 ``submission_answers`` 行（交卷时按空白处理，
R11）。文字只含空白视同没写（不然会被当成「有作答内容」送去自动给分）。``answered_at`` 只在这道题的
内容真的变了时更新（前端每 10 秒整批自动保存，没变的题不该刷新时间戳）。
"""

from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Final
from uuid import UUID

from sqlalchemy import ColumnElement, Integer, func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.sql.compiler import SQLCompiler
from sqlalchemy.sql.functions import FunctionElement

from jianti_adapters.db.models.teaching import Assignment, AssignmentItem, Submission, SubmissionAnswer
from jianti_adapters.teaching.assignments_repository import load_items
from jianti_core.errors import NotFoundError, ValidationError
from jianti_domains.enums import AssignmentStatus, QuestionType, SubmissionStatus
from jianti_domains.teaching.submission_state import ensure_student_can_write

#: 快照里没有选项（识题漏了选项的选择题）时，选项字母退回到 A~H（同 ``scoring.parse_choice_keys``）。
_FALLBACK_CHOICE = re.compile(r"^[A-H]$")
_CHOICE_TYPES: Final = frozenset({QuestionType.SINGLE, QuestionType.MULTIPLE})


def aware(value: datetime | None) -> datetime | None:
    """PostgreSQL 返回带时区的时间；测试用的 SQLite 返回 naive 的（存的是 UTC）。"""
    if value is None or value.tzinfo is not None:
        return value
    return value.replace(tzinfo=UTC)


@dataclass(frozen=True, slots=True)
class MySubmission:
    submission: Submission
    assignment: Assignment

    def closed(self) -> bool:
        return self.assignment.status is AssignmentStatus.CLOSED

    def past_due(self, now: datetime) -> bool:
        due_at = aware(self.assignment.due_at)
        return due_at is not None and now > due_at

    def ensure_writable(self, now: datetime) -> None:
        """R13：关闭 → 409 ``assignment_closed``；过期 → 409 ``assignment_past_due``；
        已交卷 → 409 ``resource_not_writable``。
        """
        ensure_student_can_write(
            status=self.submission.status,
            assignment_status=self.assignment.status,
            due_at=aware(self.assignment.due_at),
            now=now,
        )


class _array_length(FunctionElement[int]):  # noqa: N801 —— SQLAlchemy 自定义函数的惯用小写命名
    """文本数组列的元素个数（空数组 / NULL → 0）。``TEXT_ARRAY`` 在 PostgreSQL 是原生 ``text[]``、
    在 SQLite（api 测试）是 JSON 文本，两边的取长度函数不同。
    """

    type = Integer()
    inherit_cache = True


@compiles(_array_length, "postgresql")
def _array_length_pg(element: _array_length, compiler: SQLCompiler, **kw: Any) -> str:
    return f"COALESCE(cardinality({compiler.process(element.clauses, **kw)}), 0)"


@compiles(_array_length, "sqlite")
def _array_length_sqlite(element: _array_length, compiler: SQLCompiler, **kw: Any) -> str:
    # JSON 'null' / 非数组 → 0；SQL NULL → NULL，再 COALESCE 成 0。
    return f"COALESCE(json_array_length({compiler.process(element.clauses, **kw)}), 0)"


def answered_condition() -> ColumnElement[bool]:
    """这道题「已有作答内容」：选项非空 / 文字非空白 / 照片非空，任一即算。

    与交卷时的口径一致（``submission_service._has_content``；保存草稿时只含空白的文字已清成 ``NULL``，
    这里再 ``trim`` 一次兜底）。前端作答页的 ``isAnswered`` 还把只有空分隔符「；」的填空算未答——前端
    ``joinBlanks`` 在每个空都没填时存空串，这种文字不会落库，两边口径因此一致。
    """
    return (
        (_array_length(SubmissionAnswer.choice_keys) > 0)
        | (func.coalesce(func.trim(SubmissionAnswer.answer_text), "") != "")
        | (_array_length(SubmissionAnswer.image_keys) > 0)
    )


@dataclass(frozen=True, slots=True)
class MySubmissionSummary:
    """「我的作业」列表的一行：提交 + 作业，外加题数与本人已答题数（进度环用）。"""

    record: MySubmission
    #: 这份作业的题数（``assignment_items`` 行数）。
    question_count: int
    #: 本人已有作答内容的题数（``answered_condition``）。
    answered_count: int


async def list_my_submissions(
    session: AsyncSession, *, tenant_id: UUID, student_id: UUID
) -> list[MySubmissionSummary]:
    """当前学生的全部提交，按截止时间升序、没有截止时间的排后（同截止时间按布置时间新的在前）。

    一条查询：题数与已答题数是两个关联标量子查询（``assignment_items`` 按作业、``submission_answers``
    按提交计数），不按作业逐个回查。
    """
    question_count = (
        select(func.count())
        .select_from(AssignmentItem)
        .where(
            AssignmentItem.tenant_id == tenant_id, AssignmentItem.assignment_id == Submission.assignment_id
        )
        .correlate(Submission)
        .scalar_subquery()
    )
    answered_count = (
        select(func.count())
        .select_from(SubmissionAnswer)
        .where(SubmissionAnswer.submission_id == Submission.id, answered_condition())
        .correlate(Submission)
        .scalar_subquery()
    )
    rows = await session.execute(
        select(Submission, Assignment, question_count, answered_count)
        .join(Assignment, Assignment.id == Submission.assignment_id)
        .where(Submission.tenant_id == tenant_id, Submission.student_id == student_id)
        .order_by(
            Assignment.due_at.is_(None),
            Assignment.due_at,
            Assignment.created_at.desc(),
            Submission.id,
        )
    )
    return [
        MySubmissionSummary(
            record=MySubmission(submission=submission, assignment=assignment),
            question_count=int(questions or 0),
            answered_count=int(answered or 0),
        )
        for submission, assignment, questions, answered in rows.all()
    ]


async def load_my_submission(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    student_id: UUID,
    submission_id: UUID,
    for_update: bool = False,
) -> MySubmission:
    """当前学生的一份提交；别人的 / 跨租户 / 不存在一律 ``NotFoundError``。

    ``for_update`` 只锁提交行（``FOR UPDATE OF submissions``）——作业行被同一作业的全部学生共享，锁它会让
    全班的自动保存互相排队。
    """
    statement = (
        select(Submission, Assignment)
        .join(Assignment, Assignment.id == Submission.assignment_id)
        .where(
            Submission.id == submission_id,
            Submission.tenant_id == tenant_id,
            Submission.student_id == student_id,
        )
    )
    if for_update:
        statement = statement.with_for_update(of=Submission).execution_options(populate_existing=True)
    row = (await session.execute(statement)).first()
    if row is None:
        raise NotFoundError()
    submission, assignment = row
    return MySubmission(submission=submission, assignment=assignment)


async def load_submission_items(session: AsyncSession, record: MySubmission) -> list[AssignmentItem]:
    return await load_items(
        session, tenant_id=record.submission.tenant_id, assignment_id=record.submission.assignment_id
    )


async def load_answers(session: AsyncSession, *, submission_id: UUID) -> dict[UUID, SubmissionAnswer]:
    rows = await session.execute(
        select(SubmissionAnswer).where(SubmissionAnswer.submission_id == submission_id)
    )
    return {answer.question_id: answer for answer in rows.scalars()}


async def load_answer(
    session: AsyncSession, *, submission_id: UUID, question_id: UUID
) -> SubmissionAnswer | None:
    return (
        await session.execute(
            select(SubmissionAnswer).where(
                SubmissionAnswer.submission_id == submission_id, SubmissionAnswer.question_id == question_id
            )
        )
    ).scalar_one_or_none()


async def load_item(session: AsyncSession, record: MySubmission, question_id: UUID) -> AssignmentItem:
    """这份作业里的一道题；不在这份作业里 → ``NotFoundError``。"""
    item = (
        await session.execute(
            select(AssignmentItem).where(
                AssignmentItem.tenant_id == record.submission.tenant_id,
                AssignmentItem.assignment_id == record.submission.assignment_id,
                AssignmentItem.question_id == question_id,
            )
        )
    ).scalar_one_or_none()
    if item is None:
        raise NotFoundError()
    return item


def mark_started(submission: Submission, now: datetime) -> None:
    """R1：``assigned → in_progress``（第一次打开作答、第一次保存或附照片）。其余状态原样不动，幂等。"""
    if submission.status is SubmissionStatus.ASSIGNED:
        submission.status = SubmissionStatus.IN_PROGRESS
        if submission.started_at is None:
            submission.started_at = now
        submission.updated_at = now


# ── 保存草稿 ────────────────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class AnswerDraft:
    """一道题的草稿。``choice_keys`` / ``text`` 为 ``UNSET`` 表示这次不改这一项（前端只发变了的字段）；

    给了空列表 / 空串（或 ``None``）表示清空。
    """

    question_id: UUID
    choice_keys: Sequence[str] | _Unset | None
    text: str | _Unset | None


class _Unset:
    """「请求里没有这个字段」的哨兵（区别于显式给 ``null`` 清空）。只用 ``isinstance`` 判断。"""

    def __repr__(self) -> str:
        return "UNSET"


UNSET: Final = _Unset()


def has_structured_content(drafts: Sequence[AnswerDraft]) -> bool:
    """这批草稿里有没有点选 / 文字内容（R22：``photo`` 模式不收）。清空不算内容。"""
    for draft in drafts:
        if not isinstance(draft.choice_keys, _Unset) and draft.choice_keys:
            return True
        if not isinstance(draft.text, _Unset) and _clean_text(draft.text) is not None:
            return True
    return False


def _clean_text(text: str | None) -> str | None:
    if text is None or not text.strip():
        return None
    return text


def _clean_choice_keys(item: AssignmentItem, keys: Sequence[str] | None) -> list[str] | None:
    """校验并规整选项字母：必须是这道选择题的选项、单选至多一个；保序去重。非选择题不收选项。"""
    if not keys:
        return None
    question_type = QuestionType(item.snapshot["type"])
    if question_type not in _CHOICE_TYPES:
        raise ValidationError(
            "这道题不是选择题", reason="choice_keys_not_allowed", questionId=str(item.question_id)
        )
    unique = list(dict.fromkeys(keys))
    options = item.snapshot.get("options") or []
    allowed = {option.get("key") for option in options if isinstance(option, Mapping)}
    allowed.discard(None)  # 脏快照里没有 key 的选项不算数，全没有就退回 A~H
    for key in unique:
        valid = key in allowed if allowed else bool(_FALLBACK_CHOICE.match(key))
        if not valid:
            raise ValidationError("选项不存在", reason="unknown_choice_key", questionId=str(item.question_id))
    if question_type is QuestionType.SINGLE and len(unique) > 1:
        raise ValidationError("单选题只能选一个选项", reason="single_choice_multiple_keys")
    return unique


async def save_drafts(
    session: AsyncSession,
    *,
    record: MySubmission,
    drafts: Sequence[AnswerDraft],
    now: datetime,
) -> int:
    """把草稿写进 ``submission_answers``，只写内容真的变了的题（``answered_at`` 随之更新）；返回写了几题。

    调用方已锁提交行并判过可写与答题方式。题不在这份作业里 / 同一题出现两次 → 422（整批不写）。
    """
    items = {item.question_id: item for item in await load_submission_items(session, record)}
    seen: set[UUID] = set()
    for draft in drafts:
        if draft.question_id not in items:
            raise ValidationError(
                "题目不在这份作业里", reason="unknown_question", questionId=str(draft.question_id)
            )
        if draft.question_id in seen:
            raise ValidationError(
                "同一道题出现了两次", reason="duplicate_question", questionId=str(draft.question_id)
            )
        seen.add(draft.question_id)

    existing = await load_answers(session, submission_id=record.submission.id)
    changed = 0
    for draft in drafts:
        item = items[draft.question_id]
        row = existing.get(draft.question_id)
        old_keys = list(row.choice_keys) if row is not None and row.choice_keys else None
        old_text = row.answer_text if row is not None else None
        new_keys = (
            old_keys if isinstance(draft.choice_keys, _Unset) else _clean_choice_keys(item, draft.choice_keys)
        )
        new_text = old_text if isinstance(draft.text, _Unset) else _clean_text(draft.text)
        if new_keys == old_keys and new_text == old_text:
            continue
        changed += 1
        if row is None:
            session.add(
                SubmissionAnswer(
                    tenant_id=record.submission.tenant_id,
                    submission_id=record.submission.id,
                    question_id=draft.question_id,
                    answer_text=new_text,
                    choice_keys=new_keys,
                    image_keys=None,
                    answered_at=now,
                    updated_at=now,
                )
            )
        else:
            row.choice_keys = new_keys
            row.answer_text = new_text
            row.answered_at = now
            row.updated_at = now
    mark_started(record.submission, now)
    await session.flush()
    return changed


# ── 照片 ────────────────────────────────────────────────────────────────────


def image_keys_of(row: SubmissionAnswer | None) -> list[str]:
    return list(row.image_keys) if row is not None and row.image_keys else []


async def attach_image(
    session: AsyncSession,
    *,
    record: MySubmission,
    question_id: UUID,
    row: SubmissionAnswer | None,
    key: str,
    now: datetime,
) -> SubmissionAnswer:
    """把一张已校验的照片追加到这道题（已经附过同一个 key 就原样返回，确认重试幂等）。"""
    keys = image_keys_of(row)
    if row is None:
        row = SubmissionAnswer(
            tenant_id=record.submission.tenant_id,
            submission_id=record.submission.id,
            question_id=question_id,
            answer_text=None,
            choice_keys=None,
            image_keys=[key],
            answered_at=now,
            updated_at=now,
        )
        session.add(row)
    elif key not in keys:
        # 整列重新赋值（不是原地 append）：ARRAY / JSON 列的原地修改 SQLAlchemy 侦测不到。
        row.image_keys = [*keys, key]
        row.answered_at = now
        row.updated_at = now
    mark_started(record.submission, now)
    await session.flush()
    return row


async def detach_image(
    session: AsyncSession, *, record: MySubmission, row: SubmissionAnswer | None, key: str, now: datetime
) -> SubmissionAnswer | None:
    """从这道题去掉一张照片的引用（没附过就什么都不做，幂等）。对象本身留给 ``jianti-admin gc-objects``：
    这里删对象的话，请求事务万一提交失败，库里还引用着一个已经没了的对象。
    """
    keys = image_keys_of(row)
    if row is None or key not in keys:
        return row
    row.image_keys = [existing for existing in keys if existing != key] or None
    row.answered_at = now
    row.updated_at = now
    await session.flush()
    return row


def answer_payload(row: SubmissionAnswer | None) -> dict[str, Any]:
    """``AnswerOut`` 的原料（图片还是 key，由 API 层签名）。"""
    if row is None:
        return {"choice_keys": None, "text": None, "image_keys": [], "answered_at": None}
    return {
        "choice_keys": list(row.choice_keys) if row.choice_keys else None,
        "text": row.answer_text,
        "image_keys": image_keys_of(row),
        "answered_at": aware(row.answered_at),
    }


__all__ = [
    "UNSET",
    "AnswerDraft",
    "MySubmission",
    "MySubmissionSummary",
    "answer_payload",
    "answered_condition",
    "attach_image",
    "aware",
    "detach_image",
    "has_structured_content",
    "image_keys_of",
    "list_my_submissions",
    "load_answer",
    "load_answers",
    "load_item",
    "load_my_submission",
    "load_submission_items",
    "mark_started",
    "save_drafts",
]
