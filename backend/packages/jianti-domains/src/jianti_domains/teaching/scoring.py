"""判分归一化（docs/plan/13 R11/R12，签名与常量照 §4.3 抄）。

自动判分只回答「这道题能不能自动定分，定多少」；哪些题**要不要**送自动判分（R11：有内容、
`answer_status=present`、非 `answer` 题型……）已经内嵌在 ``grade_objective`` 的判定顺序里，
调用方（``jianti_adapters.teaching``）不需要再单独过一遍 R11 的判断表。零 IO。
"""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Sequence
from dataclasses import dataclass
from decimal import ROUND_FLOOR, Decimal
from typing import Final, Literal

from jianti_domains.enums import AnswerStatus, QuestionType

#: 每道题最多附几张作答照片（docs/plan/13 全局约束）。
MAX_IMAGES_PER_ANSWER: Final = 3

#: 标准答案里各种「或」类分隔符：半角/全角逗号、分号、顿号、``┋``（识题的多选写法）、空白（含全角空格）。
_CHOICE_SEPARATORS = re.compile(r"[,;、，；┋|\s]+")
_CHOICE_LETTERS = re.compile(r"^[A-H]+$")


def normalize_answer(s: str) -> str:
    """填空题整串归一化：全角转半角、去空白、统一中文标点、转小写。"""
    s = unicodedata.normalize("NFKC", s)
    s = re.sub(r"\s+", "", s)
    s = s.replace("，", ",").replace("；", ";")  # NFKC 之后多半已是半角，保留以对齐规格字面
    return s.lower()


#: 「字母 + 选项原文」写法里的选项标记：``B.`` ``B:`` ``B)`` ``B、``（NFKC 之后全角句点 / 冒号已是半角）。
_OPTION_MARK = re.compile(r"([A-Ha-h])\s*[.:)、]")
#: 两个选项标记之间允许的明确分隔符（多选题的各选项常用 ``┋`` 隔开）。
_OPTION_SEPARATORS = "┋|;,/、"


def _parse_option_marked(answer: str) -> frozenset[str] | None:
    """识题入库的标准答案多是「B.选项原文」（库里单选 464/643、多选 157/164 是这种写法），不是纯字母。

    保守解析：必须**以选项标记开头**；后面每个大写选项标记都必须紧跟在明确的分隔符之后（``A.甲┋D.乙``），
    否则视为有歧义（选项原文里带了 ``A.``、或写成「B.对 或 C.也对」）→ ``None``，仍转人工，不冒险判错。
    字母后面没有分隔符的（``D王羲之``）同样不认——无法与英文单词区分。
    """
    text = unicodedata.normalize("NFKC", answer).strip()
    text = re.sub(r"^\(([A-Ha-h])\)", r"\1)", text)  # 「(B) 原文」写法
    first = _OPTION_MARK.match(text)
    if first is None:
        return None
    keys = {first.group(1).upper()}
    for mark in re.finditer(r"(?<![A-Za-z])([A-H])\s*[.:)、]", text):
        if mark.start() == 0:
            continue
        before = text[: mark.start()].rstrip()
        if not before or before[-1] not in _OPTION_SEPARATORS:
            return None
        keys.add(mark.group(1))
    return frozenset(keys)


def parse_choice_keys(answer: str | None) -> frozenset[str] | None:
    """标准答案 → 选项字母集合。

    两种写法：纯字母（去掉 , ; 、 与空白后必须全是 A~H，大小写不敏感），或「字母 + 选项原文」
    （``B.“益”解释为“增添”``，见 ``_parse_option_marked``）。都不是 → ``None``（转人工，不判错）。
    """
    if not answer:
        return None
    stripped = _CHOICE_SEPARATORS.sub("", answer)
    if not stripped:
        return None
    upper = stripped.upper()
    if _CHOICE_LETTERS.match(upper):
        return frozenset(upper)
    return _parse_option_marked(answer)


def quantize_half(value: Decimal) -> Decimal:
    """向下取到 0.5 的整数倍，保留两位小数（多选部分给分，R12/D5）。"""
    steps = (value * 2).to_integral_value(rounding=ROUND_FLOOR)
    return (steps / 2).quantize(Decimal("0.01"))


@dataclass(frozen=True, slots=True)
class AutoGrade:
    outcome: Literal["scored", "needs_review"]
    score: Decimal | None  # scored 时必有


def grade_objective(
    *,
    question_type: QuestionType,
    answer_status: AnswerStatus,
    standard_answer: str | None,
    choice_keys: Sequence[str] | None,
    text: str | None,
    has_images: bool,
    max_score: Decimal,
    partial_credit_multiple: bool,
) -> AutoGrade:
    """R11/R12。顺序：无任何作答内容 → (answer_status missing ? needs_review : scored 0)；
    answer_status missing → needs_review；answer 题型 → needs_review；
    single/multiple：choice_keys 为空但有图 → needs_review；标准答案解析失败（或单选不是恰好 1 个字母）
    → needs_review；集合相等 → max；多选且开关开、非空真子集且无错选 → quantize_half(max/2)；
    其余 → 0；fill：text 为空但有图 → needs_review；normalize 相等 → max；否则 → needs_review。
    """
    has_content = bool(choice_keys) or bool(text) or has_images
    if not has_content:
        if answer_status is AnswerStatus.MISSING:
            return AutoGrade("needs_review", None)
        return AutoGrade("scored", Decimal("0"))

    if answer_status is AnswerStatus.MISSING:
        return AutoGrade("needs_review", None)

    if question_type is QuestionType.ANSWER:
        return AutoGrade("needs_review", None)

    if question_type in (QuestionType.SINGLE, QuestionType.MULTIPLE):
        if not choice_keys and has_images:
            return AutoGrade("needs_review", None)
        standard = parse_choice_keys(standard_answer)
        if standard is None:
            return AutoGrade("needs_review", None)
        if question_type is QuestionType.SINGLE and len(standard) != 1:
            return AutoGrade("needs_review", None)
        given = frozenset(key.upper() for key in (choice_keys or ()))
        if given == standard:
            return AutoGrade("scored", max_score)
        if (
            question_type is QuestionType.MULTIPLE
            and partial_credit_multiple
            and given
            and given < standard
        ):
            return AutoGrade("scored", quantize_half(max_score / 2))
        return AutoGrade("scored", Decimal("0"))

    # question_type is QuestionType.FILL（四种取值已在上面穷举掉另外三种）
    if not text and has_images:
        return AutoGrade("needs_review", None)
    if normalize_answer(text or "") == normalize_answer(standard_answer or ""):
        return AutoGrade("scored", max_score)
    return AutoGrade("needs_review", None)
