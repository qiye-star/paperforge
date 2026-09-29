"""评语模板的纯规则（13 追加需求）：规范化、每类上限、内置预设与本人模板的去重合并。"""

from __future__ import annotations

import pytest

from jianti_core.errors import ValidationError
from jianti_domains.enums import CommentTemplateKind
from jianti_domains.teaching.comment_templates import (
    BUILTIN_TEMPLATES,
    MAX_TEMPLATE_TEXT_LENGTH,
    MAX_TEMPLATES_PER_KIND,
    builtin_texts_to_show,
    ensure_can_add,
    normalize_template_text,
)


def test_normalize_trims_and_collapses_whitespace() -> None:
    assert normalize_template_text("  思路  正确\n\t计算　有误 ") == "思路 正确 计算 有误"


def test_normalize_accepts_boundary_lengths() -> None:
    assert normalize_template_text("好") == "好"
    assert normalize_template_text("长" * MAX_TEMPLATE_TEXT_LENGTH) == "长" * MAX_TEMPLATE_TEXT_LENGTH
    # 长度按折叠之后算。
    assert len(normalize_template_text("长" * 198 + "     长")) == MAX_TEMPLATE_TEXT_LENGTH


@pytest.mark.parametrize(
    "text", ["", "   ", "\n\t", "长" * (MAX_TEMPLATE_TEXT_LENGTH + 1), "a\x00b", "a\x7fb", "a\x1bb"]
)
def test_normalize_rejects(text: str) -> None:
    with pytest.raises(ValidationError):
        normalize_template_text(text)


def test_limit_is_50_per_kind() -> None:
    assert MAX_TEMPLATES_PER_KIND == 50
    ensure_can_add(MAX_TEMPLATES_PER_KIND - 1)
    with pytest.raises(ValidationError):
        ensure_can_add(MAX_TEMPLATES_PER_KIND)


def test_builtin_presets_are_frozen() -> None:
    assert BUILTIN_TEMPLATES[CommentTemplateKind.QUESTION] == (
        "思路正确，计算有误",
        "步骤完整，书写规范",
        "审题不清，注意题目条件",
        "答案正确，过程略简",
        "没有作答",
    )
    assert BUILTIN_TEMPLATES[CommentTemplateKind.SUBMISSION] == (
        "整体完成得不错，继续保持",
        "基础扎实，注意审题",
        "计算失误较多，建议订正后再练",
        "书写工整，思路清晰",
        "把错题整理进错题本并订正",
    )
    # 预设本身必须是规范化之后的样子，否则「同文字去重」对不上。
    for texts in BUILTIN_TEMPLATES.values():
        assert all(normalize_template_text(text) == text for text in texts)


def test_builtins_to_show_drops_owned_texts_and_keeps_order() -> None:
    kind = CommentTemplateKind.QUESTION
    assert builtin_texts_to_show(kind, []) == BUILTIN_TEMPLATES[kind]
    assert builtin_texts_to_show(kind, ["没有作答", "别的评语", "思路正确，计算有误"]) == (
        "步骤完整，书写规范",
        "审题不清，注意题目条件",
        "答案正确，过程略简",
    )
    # 只按本类预设去重：另一类的预设文字不影响。
    assert (
        builtin_texts_to_show(kind, list(BUILTIN_TEMPLATES[CommentTemplateKind.SUBMISSION]))
        == (BUILTIN_TEMPLATES[kind])
    )
