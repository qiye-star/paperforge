"""jianti_domains.ingestion.integrity 的单元测试。

零 IO。表驱动用例覆盖 lib/document-integrity.ts 的原始行为（legacy_* 前缀）、
决策 18 的真实数据序列（real_2020_*）、以及 JS Number() 语义的移植正确性（js_*）。
"""

from uuid import UUID, uuid4

import pytest

from jianti_domains.ingestion.integrity import (
    DocumentIntegrity,
    IntegrityCode,
    SectionIntegrity,
    integrity_failure,
    integrity_warnings,
    is_valid_question_number,
    missing_positive_numbers,
    review_ready,
    section_gaps,
)

# ── missing_positive_numbers ──────────────────────────────────────────────

MISSING_POSITIVE_NUMBERS_CASES = [
    pytest.param([1, 2, 3, 6, 7], None, [4, 5], id="legacy_question_gap"),
    pytest.param([1, 2, 4], 4, [3], id="legacy_page_gap_to_declared_count"),
    pytest.param([*range(1, 25), 26], None, [25], id="real_2020_section1_answers"),
    pytest.param([n for n in range(1, 25) if n != 19], None, [19], id="real_2020_section2_renumbered"),
    pytest.param(list(range(1, 12)), None, [], id="real_2020_section3_renumbered"),
    pytest.param(["1", "1", 2, "03"], None, [], id="js_number_coercion"),
    pytest.param(["abc", "3.5", "1_0", 4], None, [1, 2, 3], id="js_number_rejects_non_integers"),
    pytest.param([5], 0, [], id="nullish_zero_maximum_is_honored"),
    pytest.param([1, 2, 5], 3, [3], id="values_above_maximum_not_reported"),
    pytest.param([], 3, [1, 2, 3], id="empty_with_expected_maximum"),
    pytest.param([], None, [], id="empty_without_expected_maximum"),
]


@pytest.mark.parametrize(("values", "expected_maximum", "expected"), MISSING_POSITIVE_NUMBERS_CASES)
def test_missing_positive_numbers(
    values: list[int | str], expected_maximum: int | None, expected: list[int]
) -> None:
    assert missing_positive_numbers(values, expected_maximum) == expected


IS_VALID_QUESTION_NUMBER_CASES = [
    pytest.param("1", True, id="single_digit"),
    pytest.param("24", True, id="two_digits"),
    pytest.param("01", False, id="leading_zero"),
    pytest.param("0", False, id="zero"),
    pytest.param("", False, id="empty"),
    pytest.param("1a", False, id="trailing_letter"),
    pytest.param("１", False, id="full_width_digit"),
]


@pytest.mark.parametrize(("value", "expected"), IS_VALID_QUESTION_NUMBER_CASES)
def test_is_valid_question_number(value: str, expected: bool) -> None:
    assert is_valid_question_number(value) is expected


# ── DocumentIntegrity / review_ready ──────────────────────────────────────


def _doc(
    *,
    page_count: int,
    stored_pages: tuple[int, ...] = (),
    complete_pages: tuple[int, ...] = (),
    sections: tuple[SectionIntegrity, ...] = (),
) -> DocumentIntegrity:
    return DocumentIntegrity(
        document_id=uuid4(),
        tenant_id=uuid4(),
        page_count=page_count,
        stored_page_numbers=stored_pages,
        complete_page_numbers=complete_pages,
        sections=sections,
    )


def _section(
    numbers: tuple[int, ...], *, invalid: tuple[str, ...] = (), is_question_section: bool = True
) -> SectionIntegrity:
    return SectionIntegrity(
        section_id=uuid4(),
        ordinal=0,
        label="default",
        is_question_section=is_question_section,
        numbers=numbers,
        invalid_numbers=invalid,
    )


def test_review_ready_true_for_complete_document() -> None:
    doc = _doc(page_count=2, stored_pages=(1, 2), complete_pages=(1, 2), sections=(_section((1, 2)),))
    assert review_ready(doc) is True
    assert integrity_failure(doc) is None


def test_review_ready_false_when_page_missing() -> None:
    doc = _doc(page_count=3, stored_pages=(1, 2), complete_pages=(1, 2), sections=(_section((1, 3)),))
    assert review_ready(doc) is False
    failure = integrity_failure(doc)
    assert failure is not None
    assert failure.code == IntegrityCode.MISSING_PAGES
    assert failure.numbers == (3,)


def test_review_ready_false_when_page_unexpected() -> None:
    doc = _doc(page_count=1, stored_pages=(1, 2), complete_pages=(1, 2), sections=(_section((1,)),))
    assert review_ready(doc) is False
    failure = integrity_failure(doc)
    assert failure is not None
    assert failure.code == IntegrityCode.UNEXPECTED_PAGES
    assert failure.numbers == (2,)


def test_review_ready_false_when_page_incomplete() -> None:
    doc = _doc(page_count=2, stored_pages=(1, 2), complete_pages=(1,), sections=(_section((1,)),))
    assert review_ready(doc) is False
    failure = integrity_failure(doc)
    assert failure is not None
    assert failure.code == IntegrityCode.INCOMPLETE_PAGES
    assert failure.numbers == (2,)


def test_review_ready_false_when_invalid_question_number() -> None:
    doc = _doc(
        page_count=1,
        stored_pages=(1,),
        complete_pages=(1,),
        sections=(_section((), invalid=("01",)),),
    )
    assert review_ready(doc) is False
    failure = integrity_failure(doc)
    assert failure is not None
    assert failure.code == IntegrityCode.INVALID_QUESTION_NUMBERS
    assert failure.numbers == ("01",)


def test_review_ready_false_when_zero_questions() -> None:
    doc = _doc(page_count=1, stored_pages=(1,), complete_pages=(1,), sections=(_section(()),))
    assert review_ready(doc) is False
    failure = integrity_failure(doc)
    assert failure is not None
    assert failure.code == IntegrityCode.NO_QUESTIONS


def test_review_ready_false_when_page_count_is_zero() -> None:
    doc = _doc(page_count=0, sections=(_section((1,)),))
    assert review_ready(doc) is False


def test_review_ready_true_despite_section_gap() -> None:
    """决策 18：节内缺号只警告，不阻断 review_ready。"""
    doc = _doc(page_count=1, stored_pages=(1,), complete_pages=(1,), sections=(_section((1, 2, 4)),))
    assert review_ready(doc) is True
    assert section_gaps(doc) == {doc.sections[0].section_id: [3]}


def test_section_gaps_reports_gap_per_section() -> None:
    s1 = _section((1, 2, 4))
    s2 = _section((1, 2, 3))
    doc = _doc(page_count=1, stored_pages=(1,), complete_pages=(1,), sections=(s1, s2))
    gaps = section_gaps(doc)
    assert gaps == {s1.section_id: [3]}
    assert s2.section_id not in gaps


def test_section_gaps_real_2020_sequences() -> None:
    """决策 18 引用的真实数据：2020 答案 1..24,26 → 重排 1..24（缺 19） → 重排 1..11。"""
    s1 = _section((*range(1, 25), 26))
    s2 = _section(tuple(n for n in range(1, 25) if n != 19))
    s3 = _section(tuple(range(1, 12)))
    doc = _doc(page_count=1, stored_pages=(1,), complete_pages=(1,), sections=(s1, s2, s3))
    assert section_gaps(doc) == {s1.section_id: [25], s2.section_id: [19]}
    assert review_ready(doc) is True


def test_integrity_failure_code_precedence() -> None:
    """缺页优先于非法题号——即便两者同时存在，也只报第一个。"""
    doc = _doc(
        page_count=2,
        stored_pages=(1,),
        complete_pages=(1,),
        sections=(_section((), invalid=("01",)),),
    )
    failure = integrity_failure(doc)
    assert failure is not None
    assert failure.code == IntegrityCode.MISSING_PAGES


def test_integrity_warnings_are_not_failures() -> None:
    doc = _doc(page_count=1, stored_pages=(1,), complete_pages=(1,), sections=(_section((1, 3)),))
    warnings = integrity_warnings(doc)
    assert len(warnings) == 1
    assert warnings[0].missing_numbers == (2,)
    assert integrity_failure(doc) is None


def test_non_question_section_does_not_count_toward_questions_ok() -> None:
    """「考情汇总」这类非题目节——即便题号列为空，也不该触发 NO_QUESTIONS 之外的判定干扰。"""
    summary = _section((), is_question_section=False)
    real = _section((1, 2))
    doc = _doc(page_count=1, stored_pages=(1,), complete_pages=(1,), sections=(summary, real))
    assert review_ready(doc) is True
    assert doc.question_count == 2


# ── 旧测试的逐字复刻（tests/document-integrity.test.mjs）───────────────────


def test_legacy_fixture_parity() -> None:
    """复刻 tests/document-integrity.test.mjs 的「缺页 + 缺题号」用例。

    旧实现：文档 3 页只存了 2 页，题目缺第 2 题 —— pagesComplete=False,
    questionsComplete=False, reviewReady=False。
    新实现按节判定：这里只有一个默认节，缺号 [2] 变成 warning 而不是 failure，
    但 review_ready 仍为 False——因为是 pages_ok 失败，不是 questions_ok。
    """
    section = _section((1, 3))  # 题目：第 1、3 题
    doc = _doc(page_count=3, stored_pages=(1, 2), complete_pages=(1, 2), sections=(section,))

    assert doc.missing_page_numbers == (3,)
    assert doc.unexpected_page_numbers == ()
    assert doc.incomplete_page_numbers == ()
    assert doc.question_count == 2
    assert doc.invalid_number_count == 0
    assert doc.pages_ok is False
    assert doc.questions_ok is True  # 题号本身合法，只是节内有缺号（warning）
    assert review_ready(doc) is False
    assert section_gaps(doc) == {section.section_id: [2]}


def test_legacy_fixture_divergence_when_pages_complete() -> None:
    """把上一条的页面补齐后：旧实现因 missingQuestionNumbers=[2] 仍判 False；

    新实现（决策 18）里节内缺号只是 warning，不阻断，判 True。
    这一对测试把决策 18 的行为变更钉死成对照。
    """
    section = _section((1, 3))
    doc = _doc(page_count=3, stored_pages=(1, 2, 3), complete_pages=(1, 2, 3), sections=(section,))

    assert doc.pages_ok is True
    assert doc.questions_ok is True
    assert review_ready(doc) is True  # 旧实现在这里会是 False
    assert section_gaps(doc) == {section.section_id: [2]}


def test_legacy_fixture_invalid_number_blocks_review() -> None:
    """复刻旧测试「非法题号即便数值上连续也阻断审核」。"""
    section = _section((), invalid=("01",))
    doc = _doc(page_count=1, stored_pages=(1,), complete_pages=(1,), sections=(section,))

    assert doc.invalid_number_count == 1
    assert doc.questions_ok is False
    assert review_ready(doc) is False


def test_platform_tenant_id_matches_migration_literal() -> None:
    """jianti_core.types.PLATFORM_TENANT_ID 必须与 0003 迁移里内联的字面量一致。

    迁移故意不 import 这个常量（迁移是冻结快照），这条测试是两边不漂移的唯一保险。
    """
    from jianti_core.types import PLATFORM_TENANT_ID

    assert PLATFORM_TENANT_ID == UUID("00000000-0000-0000-0000-000000000001")
