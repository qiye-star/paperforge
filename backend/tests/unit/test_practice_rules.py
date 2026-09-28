"""``jianti_domains.teaching.practice``（docs/plan/13 Task 8，R14）：练习作答的判定与计分。"""

from __future__ import annotations

from decimal import Decimal

import pytest

from jianti_domains.enums import QuestionType
from jianti_domains.teaching.practice import (
    PRACTICE_DEFAULT_QUESTIONS,
    PRACTICE_MAX_QUESTIONS,
    PRACTICE_MIN_QUESTIONS,
    PRACTICE_QUESTION_TYPES,
    PracticeJudgement,
    judge_practice_answer,
    practice_score,
)


def test_constants_match_the_plan() -> None:
    assert (PRACTICE_MIN_QUESTIONS, PRACTICE_DEFAULT_QUESTIONS, PRACTICE_MAX_QUESTIONS) == (5, 10, 30)
    assert (
        frozenset({QuestionType.SINGLE, QuestionType.MULTIPLE, QuestionType.FILL}) == PRACTICE_QUESTION_TYPES
    )


def _judge(
    question_type: QuestionType,
    standard: str,
    *,
    choice_keys: list[str] | None = None,
    text: str | None = None,
    self_judged: bool | None = None,
) -> PracticeJudgement:
    return judge_practice_answer(
        question_type=question_type,
        standard_answer=standard,
        choice_keys=choice_keys,
        text=text,
        self_judged_correct=self_judged,
    )


def test_single_choice_is_judged_automatically() -> None:
    assert _judge(QuestionType.SINGLE, "B", choice_keys=["b"]) == PracticeJudgement(True, False)
    assert _judge(QuestionType.SINGLE, "B", choice_keys=["A"]) == PracticeJudgement(False, False)


def test_multiple_choice_needs_the_exact_set_no_partial_credit() -> None:
    assert _judge(QuestionType.MULTIPLE, "A,C", choice_keys=["C", "A"]) == PracticeJudgement(True, False)
    # 练习不给部分分：少选就是错。
    assert _judge(QuestionType.MULTIPLE, "A,C", choice_keys=["A"]) == PracticeJudgement(False, False)


def test_blank_answer_is_wrong() -> None:
    assert _judge(QuestionType.SINGLE, "A") == PracticeJudgement(False, False)
    assert _judge(QuestionType.FILL, "3", text="") == PracticeJudgement(False, False)


def test_fill_match_is_correct_after_normalization() -> None:
    assert _judge(QuestionType.FILL, "x=3", text=" X = 3 ") == PracticeJudgement(True, False)


def test_fill_mismatch_without_self_judgement_is_pending() -> None:
    assert _judge(QuestionType.FILL, "3", text="三") == PracticeJudgement(None, True)


def test_fill_mismatch_takes_the_self_judgement() -> None:
    assert _judge(QuestionType.FILL, "3", text="三", self_judged=True) == PracticeJudgement(True, False)
    assert _judge(QuestionType.FILL, "3", text="三", self_judged=False) == PracticeJudgement(False, False)


def test_self_judgement_is_ignored_when_the_rule_already_decided() -> None:
    """自判只用在规则判不出来的题上——选择题答错了自称「我做对了」不算数。"""
    assert _judge(QuestionType.SINGLE, "A", choice_keys=["B"], self_judged=True) == PracticeJudgement(
        False, False
    )
    assert _judge(QuestionType.FILL, "3", text="3", self_judged=False) == PracticeJudgement(True, False)


def test_unparseable_choice_standard_falls_back_to_self_judgement() -> None:
    assert _judge(QuestionType.SINGLE, "见解析", choice_keys=["A"]) == PracticeJudgement(None, True)


@pytest.mark.parametrize(
    ("judgements", "expected"),
    [
        ([True, True, True], Decimal("100.00")),
        ([True, False, False], Decimal("33.33")),
        ([True, True, False], Decimal("66.67")),
        ([False, False], Decimal("0.00")),
        ([], Decimal("0.00")),
    ],
)
def test_practice_score_is_correct_share_times_100(judgements: list[bool], expected: Decimal) -> None:
    assert practice_score(judgements) == expected
