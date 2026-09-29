"""``jianti_domains.teaching.scoring``（docs/plan/13 Task 2 Step 1）。"""

from __future__ import annotations

from decimal import Decimal
from typing import Any

import pytest

from jianti_domains.enums import AnswerStatus, QuestionType
from jianti_domains.teaching.scoring import (
    AutoGrade,
    grade_objective,
    normalize_answer,
    parse_choice_keys,
    quantize_half,
)

# ── normalize_answer ─────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("１２", "12"),  # 全角数字 → 半角
        (" x = 1 ", "x=1"),  # 空白去掉
        ("1，2", "1,2"),  # 全角逗号 → 半角
        ("a；b", "a;b"),  # 全角分号 → 半角
        ("ABC", "abc"),  # 转小写
        ("　 3", "3"),  # 全角空格（NFKC 后是半角空格）也被去掉
    ],
)
def test_normalize_answer(raw: str, expected: str) -> None:
    assert normalize_answer(raw) == expected


# ── parse_choice_keys ─────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("B", frozenset("B")),
        ("b", frozenset("B")),
        ("A,C", frozenset("AC")),
        ("A、C", frozenset("AC")),
        ("AC", frozenset("AC")),
        ("a c", frozenset("AC")),
        ("B┋C", frozenset("BC")),  # 库里真实的多选写法
        ("A┋E", frozenset("AE")),
    ],
)
def test_parse_choice_keys_valid(raw: str, expected: frozenset[str]) -> None:
    assert parse_choice_keys(raw) == expected


@pytest.mark.parametrize("raw", ["", None, "B 或 C", "选B", "I"])
def test_parse_choice_keys_invalid(raw: str | None) -> None:
    assert parse_choice_keys(raw) is None


# 13 真实栈验收：识题入库的标准答案绝大多数是「字母 + 选项原文」（单选 464/643、多选 157/164），
# 只认纯字母会让它们全部落到 needs_review、交卷时不自动判分、转去问模型。以下取自库里的真实答案。
@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("B.“益”解释为“增添”。", frozenset("B")),
        ("C.爷爷戎马一生,为党作出了卓越努力。", frozenset("C")),
        ("B.白洋淀dìng", frozenset("B")),
        ("A.撩望┋D.瞭拨", frozenset("AD")),  # 多选：各选项之间用 ┋ 隔开
        ("B．全角句点", frozenset("B")),
        ("B、顿号后的原文", frozenset("B")),
        ("B:冒号后的原文", frozenset("B")),
        ("（B）括号写法", frozenset("B")),
        ("A.甲；C.丙", frozenset("AC")),
        ("b.小写字母", frozenset("B")),
    ],
)
def test_parse_choice_keys_letter_plus_option_text(raw: str, expected: frozenset[str]) -> None:
    assert parse_choice_keys(raw) == expected


@pytest.mark.parametrize(
    "raw",
    [
        "D王羲之",  # 字母后没有分隔符：无法与英文单词区分，宁可转人工
        "选项 B. 正确",  # 不是以选项标记开头
        "I.不在 A~H 内",
        "答案是B.然后C.",
        "B.对 或 C.也对",  # 「或」表示不确定
        "Apple",
    ],
)
def test_parse_choice_keys_letter_plus_text_stays_conservative(raw: str) -> None:
    assert parse_choice_keys(raw) is None


# ── quantize_half ─────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        (Decimal("2.74"), Decimal("2.5")),
        (Decimal("3"), Decimal("3.00")),
        (Decimal("0.49"), Decimal("0.00")),
    ],
)
def test_quantize_half(raw: Decimal, expected: Decimal) -> None:
    assert quantize_half(raw) == expected


# ── grade_objective ─────────────────────────────────────────────────────

_DEFAULTS: dict[str, Any] = {
    "question_type": QuestionType.SINGLE,
    "answer_status": AnswerStatus.PRESENT,
    "standard_answer": "A",
    "choice_keys": ("A",),
    "text": None,
    "has_images": False,
    "max_score": Decimal("10"),
    "partial_credit_multiple": False,
}


def _grade(**overrides: Any) -> AutoGrade:
    params = dict(_DEFAULTS)
    params.update(overrides)
    return grade_objective(**params)


CASES: list[tuple[str, dict[str, Any], AutoGrade]] = [
    # ── 单选 ──
    ("single_correct", {"choice_keys": ("A",), "standard_answer": "A"}, AutoGrade("scored", Decimal("10"))),
    ("single_wrong", {"choice_keys": ("B",), "standard_answer": "A"}, AutoGrade("scored", Decimal("0"))),
    ("single_blank", {"choice_keys": (), "has_images": False}, AutoGrade("scored", Decimal("0"))),
    ("single_photo_only", {"choice_keys": (), "has_images": True}, AutoGrade("needs_review", None)),
    (
        "single_standard_answer_unparseable",
        {"standard_answer": "见解析"},
        AutoGrade("needs_review", None),
    ),
    (
        "single_standard_answer_two_letters",
        {"standard_answer": "AB", "choice_keys": ("A",)},
        AutoGrade("needs_review", None),
    ),
    # ── 多选 ──
    (
        "multiple_exact_match",
        {
            "question_type": QuestionType.MULTIPLE,
            "standard_answer": "A,C",
            "choice_keys": ("A", "C"),
        },
        AutoGrade("scored", Decimal("10")),
    ),
    (
        "multiple_subset_switch_off",
        {
            "question_type": QuestionType.MULTIPLE,
            "standard_answer": "A,C",
            "choice_keys": ("A",),
            "partial_credit_multiple": False,
        },
        AutoGrade("scored", Decimal("0")),
    ),
    (
        "multiple_subset_switch_on_max_5",
        {
            "question_type": QuestionType.MULTIPLE,
            "standard_answer": "A,C",
            "choice_keys": ("A",),
            "partial_credit_multiple": True,
            "max_score": Decimal("5"),
        },
        AutoGrade("scored", Decimal("2.5")),
    ),
    (
        "multiple_subset_switch_on_max_3",
        {
            "question_type": QuestionType.MULTIPLE,
            "standard_answer": "A,C",
            "choice_keys": ("A",),
            "partial_credit_multiple": True,
            "max_score": Decimal("3"),
        },
        AutoGrade("scored", Decimal("1.5")),
    ),
    (
        "multiple_with_wrong_choice_switch_on",
        {
            "question_type": QuestionType.MULTIPLE,
            "standard_answer": "A,C",
            "choice_keys": ("A", "B"),
            "partial_credit_multiple": True,
        },
        AutoGrade("scored", Decimal("0")),
    ),
    (
        "multiple_superset_switch_on",
        {
            "question_type": QuestionType.MULTIPLE,
            "standard_answer": "A,C",
            "choice_keys": ("A", "C", "D"),
            "partial_credit_multiple": True,
        },
        AutoGrade("scored", Decimal("0")),
    ),
    # ── 填空 ──
    (
        "fill_fullwidth_matches",
        {
            "question_type": QuestionType.FILL,
            "standard_answer": "1/2",
            "choice_keys": None,
            "text": "１/2",
        },
        AutoGrade("scored", Decimal("10")),
    ),
    (
        "fill_equivalent_but_not_normalized_equal",
        {
            "question_type": QuestionType.FILL,
            "standard_answer": "\\frac{2}{3}",
            "choice_keys": None,
            "text": "2/3",
        },
        AutoGrade("needs_review", None),  # 永不判 0
    ),
    (
        "fill_blank",
        {
            "question_type": QuestionType.FILL,
            "standard_answer": "1/2",
            "choice_keys": None,
            "text": None,
            "has_images": False,
        },
        AutoGrade("scored", Decimal("0")),
    ),
    (
        "fill_missing_answer_with_content",
        {
            "question_type": QuestionType.FILL,
            "answer_status": AnswerStatus.MISSING,
            "standard_answer": None,
            "choice_keys": None,
            "text": "1/2",
        },
        AutoGrade("needs_review", None),
    ),
    (
        "fill_missing_answer_blank",
        {
            "question_type": QuestionType.FILL,
            "answer_status": AnswerStatus.MISSING,
            "standard_answer": None,
            "choice_keys": None,
            "text": None,
        },
        AutoGrade("needs_review", None),
    ),
    # ── 解答题 ──
    (
        "answer_type_with_content_always_needs_review",
        {
            "question_type": QuestionType.ANSWER,
            "standard_answer": None,
            "choice_keys": None,
            "text": "一段解答过程",
        },
        AutoGrade("needs_review", None),
    ),
    (
        "answer_type_blank_is_zero",
        {
            "question_type": QuestionType.ANSWER,
            "standard_answer": None,
            "choice_keys": None,
            "text": None,
        },
        AutoGrade("scored", Decimal("0")),
    ),
]


@pytest.mark.parametrize(("_id", "overrides", "expected"), CASES, ids=[case[0] for case in CASES])
def test_grade_objective(_id: str, overrides: dict[str, Any], expected: AutoGrade) -> None:
    assert _grade(**overrides) == expected
