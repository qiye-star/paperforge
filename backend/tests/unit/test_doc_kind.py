"""detect_content_kind() —— 用 docs/pdf_test 实测的 10 组命中次数做参数化用例。

命中次数与预期题数均来自 docs/rebuild/08b §7.1（试卷/答案卷各 5 年的关键词命中表）与
docs/rebuild/16 §四（各年预期题数）；试卷本身的题目数文档未单独列出，这里用同一年份
答案卷的预期题数作代理值——两者同源于同一份考卷，量级一致，且本模块的判定只依赖
``question_count`` 的量级（用于算阈值），不依赖精确值。
"""

import pytest

from jianti_domains.enums import ContentKind
from jianti_domains.ingestion.doc_kind import detect_content_kind

# 真实测过的 5 年命中次数：(年份, 是否答案卷, 命中次数, 预期题数)
_REAL_HIT_COUNTS = [
    (2020, False, 0, 68),
    (2021, False, 0, 69),
    (2022, False, 0, 64),
    (2023, False, 0, 71),
    (2024, False, 2, 43),
    (2020, True, 68, 68),
    (2021, True, 69, 69),
    (2022, True, 64, 64),
    (2023, True, 71, 71),
    (2024, True, 47, 43),
]


@pytest.mark.parametrize(
    ("year", "is_answer_doc", "hits", "question_count"),
    _REAL_HIT_COUNTS,
    ids=[f"real_{year}_{'answer' if is_answer else 'paper'}" for year, is_answer, *_ in _REAL_HIT_COUNTS],
)
def test_real_pdf_test_hit_counts(year: int, is_answer_doc: bool, hits: int, question_count: int) -> None:
    text = "答案解析" * hits
    result = detect_content_kind(text, question_count)
    expected = ContentKind.WITH_ANSWERS if is_answer_doc else ContentKind.QUESTIONS_ONLY
    assert result is expected, f"{year} {'答案卷' if is_answer_doc else '试卷'}：{result} != {expected}"


def test_zero_questions_is_answers_only() -> None:
    """没有识别出任何题目结构、但全篇都是答案/解析内容——典型情形是独立的答案卷。"""
    assert detect_content_kind("答案解析" * 10, 0) is ContentKind.ANSWERS_ONLY


def test_zero_questions_wins_even_with_zero_hits() -> None:
    """question_count == 0 的判定在 hits 之前生效——空文档不应该落进 questions_only。"""
    assert detect_content_kind("", 0) is ContentKind.ANSWERS_ONLY


def test_threshold_boundary_exact_match_counts_as_with_answers() -> None:
    """``hits >= max(3, question_count * 0.3)`` 是闭区间——精确等于阈值也算 with_answers。"""
    text = "正确答案" * 3
    assert detect_content_kind(text, 5) is ContentKind.WITH_ANSWERS  # max(3, 1.5) == 3


def test_threshold_floor_applies_for_small_question_counts() -> None:
    """题目很少时阈值不会跌破 3——2 道题、2 次命中不该被判成有答案（下限保护）。"""
    text = "正确答案" * 2
    assert detect_content_kind(text, 2) is ContentKind.QUESTIONS_ONLY  # max(3, 0.6) == 3, 2 < 3


def test_marker_variants_all_count() -> None:
    """三种锚点关键词（答案解析/参考答案/正确答案）都要计入命中次数，不只是其中一种。"""
    text = "答案解析。参考答案：A。正确答案是 B。"
    assert detect_content_kind(text, 3) is ContentKind.WITH_ANSWERS  # 3 hits >= max(3, 0.9)
