"""自主练习的作答判定与计分（docs/plan/13 R14）。零 IO。

练习只出单选 / 多选 / 填空（``PRACTICE_QUESTION_TYPES``）：解答题没有自动给分就没有即时反馈，不进练习。
判定复用作业的 ``scoring.grade_objective``（同一套归一化与选项集合规则），满分记 1、**不给部分分**
（多选少选就是错——D5 的部分分开关是教师给作业打分用的，练习只问「对不对」）。

规则判不出来的题（填空归一化后不相等、标准答案解析不出选项字母）不调模型：把标准答案给学生看，让他
自己判「我做对了 / 我做错了」（``selfJudgedCorrect``）。还没自判的题 ``correct = None``：不入错题本、
不算对。规则已经判定的题**不认**自判——选择题答错了自称做对不算数。

练习**不计入成绩**：分数 = 做对的题数 / 总题数 × 100（两位小数），只存在练习会话上。
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from decimal import ROUND_HALF_UP, Decimal
from typing import Final

from jianti_domains.enums import AnswerStatus, QuestionType
from jianti_domains.teaching.scoring import grade_objective

#: 一次练习的题数（docs/plan/13 全局约束：5~30，默认 10）。
PRACTICE_MIN_QUESTIONS: Final = 5
PRACTICE_MAX_QUESTIONS: Final = 30
PRACTICE_DEFAULT_QUESTIONS: Final = 10
#: 进练习的题型（R14）。
PRACTICE_QUESTION_TYPES: Final = frozenset({QuestionType.SINGLE, QuestionType.MULTIPLE, QuestionType.FILL})

_FULL: Final = Decimal(1)
_HUNDRED: Final = Decimal(100)
_CENTS: Final = Decimal("0.01")


@dataclass(frozen=True, slots=True)
class PracticeJudgement:
    #: ``None`` = 规则判不出、学生也还没自判。
    correct: bool | None
    #: 要学生看着标准答案自判（``correct`` 此时必为 ``None``）。
    needs_self_judge: bool


def judge_practice_answer(
    *,
    question_type: QuestionType,
    standard_answer: str | None,
    choice_keys: Sequence[str] | None,
    text: str | None,
    self_judged_correct: bool | None,
) -> PracticeJudgement:
    """一道练习题对不对。练习题都有标准答案（R14 的出题条件），所以按 ``present`` 判；练习不收照片。"""
    grade = grade_objective(
        question_type=question_type,
        answer_status=AnswerStatus.PRESENT,
        standard_answer=standard_answer,
        choice_keys=choice_keys,
        text=text,
        has_images=False,
        max_score=_FULL,
        partial_credit_multiple=False,
    )
    if grade.outcome == "scored":
        return PracticeJudgement(correct=grade.score == _FULL, needs_self_judge=False)
    if self_judged_correct is None:
        return PracticeJudgement(correct=None, needs_self_judge=True)
    return PracticeJudgement(correct=self_judged_correct, needs_self_judge=False)


def practice_score(correct: Sequence[bool | None]) -> Decimal:
    """做对的题数 / 总题数 × 100，四舍五入到两位小数；``None``（未判定）不算对；没有题记 0。"""
    if not correct:
        return Decimal("0.00")
    right = sum(1 for value in correct if value is True)
    return (Decimal(right) * _HUNDRED / Decimal(len(correct))).quantize(_CENTS, rounding=ROUND_HALF_UP)


__all__ = [
    "PRACTICE_DEFAULT_QUESTIONS",
    "PRACTICE_MAX_QUESTIONS",
    "PRACTICE_MIN_QUESTIONS",
    "PRACTICE_QUESTION_TYPES",
    "PracticeJudgement",
    "judge_practice_answer",
    "practice_score",
]
