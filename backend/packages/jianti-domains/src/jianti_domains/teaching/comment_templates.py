"""评语模板（13 追加需求）：教师批改时一键插入的常用评语，分逐题评语与整份提交的总评两类。

纯规则，零 IO：

- ``normalize_template_text``：去首尾空白、连续空白（含换行 / 制表）折叠成一个空格，结果 1~200 字；
  折叠之后仍含控制字符（``Cc`` 类，如 ``\\x00``、``\\x7f``）的一律拒绝。唯一约束 ``(owner_id, kind, text)``
  比的是规范化之后的文字，所以「同文字」与规范化是同一个口径。
- ``MAX_TEMPLATES_PER_KIND``：每位教师每类最多 50 条自建模板（内置预设不计）。
- ``BUILTIN_TEMPLATES``：内置预设，不落库；列表里排在本人模板之后，本人已有同文字的不重复列出
  （``builtin_texts_to_show``）。
"""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Iterable
from typing import Final

from jianti_core.errors import ValidationError
from jianti_domains.enums import CommentTemplateKind

MAX_TEMPLATE_TEXT_LENGTH: Final = 200
MAX_TEMPLATES_PER_KIND: Final = 50

BUILTIN_TEMPLATES: Final[dict[CommentTemplateKind, tuple[str, ...]]] = {
    CommentTemplateKind.QUESTION: (
        "思路正确，计算有误",
        "步骤完整，书写规范",
        "审题不清，注意题目条件",
        "答案正确，过程略简",
        "没有作答",
    ),
    CommentTemplateKind.SUBMISSION: (
        "整体完成得不错，继续保持",
        "基础扎实，注意审题",
        "计算失误较多，建议订正后再练",
        "书写工整，思路清晰",
        "把错题整理进错题本并订正",
    ),
}

_WHITESPACE_RUN = re.compile(r"\s+")


def normalize_template_text(text: str) -> str:
    """规范化评语文字；空、超长或含控制字符抛 ``ValidationError``（422 ``validation_failed``）。"""
    collapsed = _WHITESPACE_RUN.sub(" ", text).strip()
    if not collapsed:
        raise ValidationError("评语不能为空")
    if len(collapsed) > MAX_TEMPLATE_TEXT_LENGTH:
        raise ValidationError(f"评语最多 {MAX_TEMPLATE_TEXT_LENGTH} 字")
    if any(unicodedata.category(ch) == "Cc" for ch in collapsed):
        raise ValidationError("评语不能包含控制字符")
    return collapsed


def ensure_can_add(existing_count: int) -> None:
    """本类已有 ``existing_count`` 条自建模板时，能否再加一条；到上限抛 ``ValidationError``。"""
    if existing_count >= MAX_TEMPLATES_PER_KIND:
        raise ValidationError(f"每类评语模板最多 {MAX_TEMPLATES_PER_KIND} 条")


def builtin_texts_to_show(kind: CommentTemplateKind, owned_texts: Iterable[str]) -> tuple[str, ...]:
    """列表里跟在本人模板之后的内置预设：按预设原顺序，去掉本人已有同文字的。"""
    owned = set(owned_texts)
    return tuple(text for text in BUILTIN_TEMPLATES[kind] if text not in owned)
