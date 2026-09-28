"""班级报表（docs/plan/13 R23，签名照 §4.3 抄）。

算法照旧 ``lib/assignment-analytics.ts:9-44`` 手算对齐（该文件只读参考，不 import）；唯一的
字面偏离是 ``class_average_rate``——旧系统在没有已评提交时返回 ``0``，这里返回 ``None``
（区分「全班平均分率是 0」与「还没法算平均分率」，供前端渲染「暂无数据」而不是「0%」）。
每题 / 每个知识点的 ``rate`` 同理（终审 B-I3 / C-I5）：
分母为 0（还没有任何已评提交，或 0 分题）时为 ``None``，
不进 ``weak_question_ids``；知识点排序时 ``None`` 排在最后。旧系统在这里返回 0，于是新布置、还没批完的作业
每道题都被判成薄弱。学生的 ``rate`` 不变（每名已评学生的分母恒为试卷总分）。

哪些提交算「已评」（``reviewed``/``published``）由调用方（``jianti_adapters.teaching.
report_repository``）筛好再传进来——``ScoredSubmission`` 本身不带 ``status``。零 IO。
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from decimal import Decimal
from typing import Final
from uuid import UUID

#: 正确率 **<** 该阈值算薄弱题（与旧 ``lib/assignment-analytics.ts:42`` 一致）。
WEAK_RATE_THRESHOLD: Final = Decimal("0.7")

_ZERO: Final = Decimal("0")


@dataclass(frozen=True, slots=True)
class ScoredSubmission:
    student_id: UUID
    student_name: str
    scores: Mapping[UUID, Decimal]


@dataclass(frozen=True, slots=True)
class ReportItem:
    question_id: UUID
    position: int
    max_score: Decimal
    tags: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class StudentRate:
    student_id: UUID
    name: str
    earned: Decimal
    maximum: Decimal
    rate: Decimal


@dataclass(frozen=True, slots=True)
class QuestionRate:
    question_id: UUID
    position: int
    earned: Decimal
    maximum: Decimal
    #: ``None`` = 没有可算的数据（分母为 0），不是 0%。
    rate: Decimal | None


@dataclass(frozen=True, slots=True)
class TagRate:
    tag: str
    earned: Decimal
    maximum: Decimal
    #: ``None`` = 没有可算的数据（分母为 0），不是 0%。
    rate: Decimal | None


@dataclass(frozen=True, slots=True)
class AssignmentReport:
    assigned_count: int
    graded_count: int
    class_average_rate: Decimal | None
    students: tuple[StudentRate, ...]
    questions: tuple[QuestionRate, ...]
    tags: tuple[TagRate, ...]
    weak_question_ids: tuple[UUID, ...]


def _rate(earned: Decimal, maximum: Decimal) -> Decimal:
    """学生的得分率：``maximum`` 为 0（或负，不该出现但防御一下）时旧系统按 0 处理，这里照抄。"""
    return earned / maximum if maximum > 0 else _ZERO


def _rate_or_none(earned: Decimal, maximum: Decimal) -> Decimal | None:
    """题 / 知识点的正确率：分母为 0 就是「没有数据」，返回 ``None``（见模块 docstring）。"""
    return earned / maximum if maximum > 0 else None


def _clamped(raw: Decimal | None, max_score: Decimal) -> Decimal:
    """单题得分夹在 ``[0, max]``——超界（含没作答按 0 算）被夹到边界，不抛错。"""
    value = raw if raw is not None else _ZERO
    return min(max_score, max(_ZERO, value))


def build_report(
    items: Sequence[ReportItem], submissions: Sequence[ScoredSubmission], *, assigned_count: int
) -> AssignmentReport:
    students: list[StudentRate] = []
    for submission in submissions:
        earned = _ZERO
        maximum = _ZERO
        for item in items:
            earned += _clamped(submission.scores.get(item.question_id), item.max_score)
            maximum += item.max_score
        students.append(
            StudentRate(
                student_id=submission.student_id,
                name=submission.student_name,
                earned=earned,
                maximum=maximum,
                rate=_rate(earned, maximum),
            )
        )
    # 得分降序，同分按姓名（Unicode 码位，不引入 ICU/拼音——见模块顶部说明）。
    students.sort(key=lambda row: (-row.earned, row.name))

    questions: list[QuestionRate] = []
    for item in items:
        earned = _ZERO
        for submission in submissions:
            earned += _clamped(submission.scores.get(item.question_id), item.max_score)
        maximum = item.max_score * len(submissions)
        questions.append(
            QuestionRate(
                question_id=item.question_id,
                position=item.position,
                earned=earned,
                maximum=maximum,
                rate=_rate_or_none(earned, maximum),
            )
        )

    tag_totals: dict[str, tuple[Decimal, Decimal]] = {}
    for item, question in zip(items, questions, strict=True):
        for tag in item.tags:
            prev_earned, prev_maximum = tag_totals.get(tag, (_ZERO, _ZERO))
            tag_totals[tag] = (prev_earned + question.earned, prev_maximum + question.maximum)
    tags = tuple(
        sorted(
            (
                TagRate(tag=tag, earned=earned, maximum=maximum, rate=_rate_or_none(earned, maximum))
                for tag, (earned, maximum) in tag_totals.items()
            ),
            # 正确率升序，没有数据的排最后；同率按名字码位。
            key=lambda row: (row.rate is None, row.rate if row.rate is not None else _ZERO, row.tag),
        )
    )

    class_earned = sum((row.earned for row in students), _ZERO)
    class_maximum = sum((row.maximum for row in students), _ZERO)
    class_average_rate = class_earned / class_maximum if class_maximum > 0 else None

    weak_question_ids = tuple(
        question.question_id
        for question in questions
        if question.rate is not None and question.rate < WEAK_RATE_THRESHOLD
    )

    return AssignmentReport(
        assigned_count=assigned_count,
        graded_count=len(submissions),
        class_average_rate=class_average_rate,
        students=tuple(students),
        questions=tuple(questions),
        tags=tags,
        weak_question_ids=weak_question_ids,
    )
