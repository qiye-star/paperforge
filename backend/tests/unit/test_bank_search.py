"""``jianti_domains.bank.search``：题库检索的纯逻辑部分（docs/rebuild/11 Task 7）。

学段 → 年级匹配式照旧 ``lib/question-repository.ts:312-314`` 的三段 ``LIKE``；``escape_like`` 与旧
``likePattern`` 同一条转义规则（``\\ % _`` 前加反斜杠，配 ``ESCAPE '\\'``）。哨兵值必须与前端
``features/bank/bankFilters.ts`` 的同名常量逐字一致。
"""

from __future__ import annotations

import pytest

from jianti_domains.bank.search import UNFILED, UNSET, GradePatterns, escape_like, stage_grade_patterns
from jianti_domains.taxonomy import GRADES_BY_STAGE, EducationStage


def test_sentinels_match_the_frontend_literals() -> None:
    assert UNSET == "__unset__"
    assert UNFILED == "unfiled"


@pytest.mark.parametrize(
    ("raw", "escaped"),
    [
        ("三角函数", "三角函数"),
        ("100%", "100\\%"),
        ("a_b", "a\\_b"),
        ("c\\d", "c\\\\d"),
        ("\\%_", "\\\\\\%\\_"),
        ("", ""),
    ],
)
def test_escape_like_prefixes_backslash_percent_and_underscore(raw: str, escaped: str) -> None:
    assert escape_like(raw) == escaped


def test_escape_like_escapes_the_backslash_itself_first() -> None:
    """先转义反斜杠再转义 ``%``：否则 ``%`` 前补上的那个反斜杠会被二次转义，``%`` 又变回通配符。"""
    assert escape_like("%") == "\\%"
    assert escape_like("\\%") == "\\\\\\%"


def test_stage_patterns_are_the_legacy_like_fragments() -> None:
    assert stage_grade_patterns("primary") == GradePatterns(any_of=(), none_of=("初", "高", "七", "八", "九"))
    assert stage_grade_patterns("middle") == GradePatterns(any_of=("初", "七", "八", "九"), none_of=())
    assert stage_grade_patterns("high") == GradePatterns(any_of=("高一", "高二", "高三", "高中"), none_of=())


def _matches(patterns: GradePatterns, grade: str) -> bool:
    """在 Python 里复刻仓储拼出的 ``LIKE '%x%'`` 条件，用来核对匹配式本身的语义。"""
    if patterns.any_of and not any(fragment in grade for fragment in patterns.any_of):
        return False
    return not any(fragment in grade for fragment in patterns.none_of)


@pytest.mark.parametrize("stage", ["primary", "middle", "high"])
def test_every_grade_of_a_stage_matches_that_stage_only(stage: EducationStage) -> None:
    """``taxonomy.GRADES_BY_STAGE`` 的 12 个年级各自只命中自己的学段。"""
    for grade_stage, grades in GRADES_BY_STAGE.items():
        for grade in grades:
            assert _matches(stage_grade_patterns(stage), grade) is (grade_stage == stage), (stage, grade)


@pytest.mark.parametrize(
    ("grade", "stage"),
    [("初三", "middle"), ("初中", "middle"), ("高中", "high"), ("小学三年级", "primary"), ("高一上", "high")],
)
def test_free_text_grades_from_documents(grade: str, stage: EducationStage) -> None:
    """文档上的年级是自由文本（识题管道写的），不止 12 个规范值。"""
    assert _matches(stage_grade_patterns(stage), grade)
