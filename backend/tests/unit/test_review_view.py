"""``jianti_domains.ingestion.review_view`` 的单元测试。

零 IO——排序与状态条统计都是纯函数（``docs/rebuild/10`` §2.4b、
``docs/plan/10-教师端-导入与审核-实施计划.md`` §1.5），直接在几个手写的小数组上穷举，
不需要 SQLite/MinIO。覆盖：

- 五个一致性等级 + ``None``（没有 variant 行）的排序权重，以及「``both_agree`` 恒为最后一
  名、冲突恒为第一名」这条产品规则；
- 排序键是**全序**：同档内合法题号按数值排（``"2"`` 在 ``"10"`` 前）、非法题号垫底、
  重复题号由题目 id 稳定兜底；
- 状态条七个计数，含 ``pendingCount = questionCount - autoIngestCount`` 与
  「未知等级不静默吞掉」两条。
"""

from typing import cast
from uuid import UUID, uuid4

import pytest

from jianti_domains.enums import ExtractionAgreement
from jianti_domains.ingestion.review_view import (
    REVIEW_AGREEMENT_RANK,
    DiagnosticQuestion,
    ReviewStats,
    review_diagnostics,
    review_rank,
    review_sort_key,
    review_stats,
)
from jianti_domains.ingestion.schema import DiagnosticKind, ParseDiagnostic

# ── review_rank / REVIEW_AGREEMENT_RANK ───────────────────────────────────

#: 期望的完整排序：冲突 → 仅视觉 → 仅文字 → 单路降级 → 无 variant 行 → 两路一致。
EXPECTED_ORDER: list[ExtractionAgreement | None] = [
    ExtractionAgreement.CONFLICT,
    ExtractionAgreement.VISION_ONLY,
    ExtractionAgreement.TEXT_ONLY,
    ExtractionAgreement.VISION_SINGLE,
    None,
    ExtractionAgreement.BOTH_AGREE,
]


def test_rank_table_covers_every_agreement_level_plus_none() -> None:
    """权重表恰好覆盖五个等级 + ``None``，没有漏项也没有多余的键。"""
    assert set(REVIEW_AGREEMENT_RANK) == {*ExtractionAgreement, None}


@pytest.mark.parametrize(("agreement", "expected"), list(enumerate(EXPECTED_ORDER)))
def test_review_rank_is_a_total_order(
    agreement: int, expected: ExtractionAgreement | None
) -> None:
    """权重两两不同（全序），且顺序就是 ``EXPECTED_ORDER``。"""
    ranks = [review_rank(level) for level in EXPECTED_ORDER]
    assert ranks == list(range(len(EXPECTED_ORDER)))
    assert review_rank(expected) == agreement


def test_ranks_are_unique_so_ordering_never_ties() -> None:
    assert len(set(REVIEW_AGREEMENT_RANK.values())) == len(REVIEW_AGREEMENT_RANK)


def test_both_agree_sorts_last_and_conflict_first() -> None:
    """规格 §2.4b 的原文要求：冲突排最前，两路一致（已自动入库）排最后。"""
    assert review_rank(ExtractionAgreement.BOTH_AGREE) == max(REVIEW_AGREEMENT_RANK.values())
    assert review_rank(ExtractionAgreement.CONFLICT) == min(REVIEW_AGREEMENT_RANK.values())


# ── review_sort_key ───────────────────────────────────────────────────────


def _ids(count: int) -> list[UUID]:
    return [uuid4() for _ in range(count)]


def test_sort_key_orders_by_agreement_then_number() -> None:
    question_ids = _ids(len(EXPECTED_ORDER))
    entries = [
        (level, str(1 + index), question_ids[index])
        for index, level in enumerate(EXPECTED_ORDER)
    ]
    shuffled = list(reversed(entries))
    ordered = sorted(shuffled, key=lambda entry: review_sort_key(*entry))
    assert [level for level, _, _ in ordered] == EXPECTED_ORDER


def test_numeric_numbers_sort_numerically_not_lexicographically() -> None:
    """``"2"`` 必须排在 ``"10"`` 之前——按字符串排会反过来。"""
    question_ids = _ids(6)
    numbers = ["10", "2", "1", "11", "3", "9"]
    entries = [
        (ExtractionAgreement.CONFLICT, number, question_ids[index])
        for index, number in enumerate(numbers)
    ]
    ordered = sorted(entries, key=lambda entry: review_sort_key(*entry))
    assert [number for _, number, _ in ordered] == ["1", "2", "3", "9", "10", "11"]


def test_invalid_numbers_sort_after_valid_ones() -> None:
    """非法题号（``"5-1"``）没有数值可比，垫在合法题号之后、按原文排。"""
    question_ids = _ids(4)
    numbers = ["5-1", "2", "5-2", "1"]
    entries = [
        (ExtractionAgreement.CONFLICT, number, question_ids[index])
        for index, number in enumerate(numbers)
    ]
    ordered = sorted(entries, key=lambda entry: review_sort_key(*entry))
    assert [number for _, number, _ in ordered] == ["1", "2", "5-1", "5-2"]


def test_same_agreement_and_number_falls_back_to_question_id() -> None:
    """题号重复时顺序仍确定——由题目 id 兜底，不随输入顺序抖动。"""
    first, second = sorted(_ids(2), key=str)
    entries = [
        (ExtractionAgreement.CONFLICT, "7", second),
        (ExtractionAgreement.CONFLICT, "7", first),
    ]
    ordered = sorted(entries, key=lambda entry: review_sort_key(*entry))
    assert [question_id for _, _, question_id in ordered] == [first, second]


# ── review_stats ──────────────────────────────────────────────────────────


def test_stats_matches_the_spec_status_bar_example() -> None:
    """规格 §2.4b 的 ``68 题 · 自动入库 44 · 待审 24（冲突 6 · 仅视觉 15 · 仅文字 3）``。"""
    agreements: list[ExtractionAgreement | None] = [
        *([ExtractionAgreement.BOTH_AGREE] * 44),
        *([ExtractionAgreement.CONFLICT] * 6),
        *([ExtractionAgreement.VISION_ONLY] * 15),
        *([ExtractionAgreement.TEXT_ONLY] * 3),
    ]
    assert review_stats(agreements) == ReviewStats(
        question_count=68,
        auto_ingest_count=44,
        pending_count=24,
        conflict_count=6,
        vision_only_count=15,
        text_only_count=3,
        vision_single_count=0,
    )


def test_stats_counts_one_per_question_at_every_level() -> None:
    agreements: list[ExtractionAgreement | None] = [*EXPECTED_ORDER, ExtractionAgreement.CONFLICT]
    stats = review_stats(agreements)
    assert stats.question_count == 7
    assert stats.auto_ingest_count == 1
    assert stats.pending_count == 6
    assert stats.conflict_count == 2
    assert stats.vision_only_count == 1
    assert stats.text_only_count == 1
    assert stats.vision_single_count == 1


def test_stats_treats_missing_variant_rows_as_pending() -> None:
    """``None``（没有 variant 行）落在 ``pendingCount`` 里，但没有自己的一档。"""
    stats = review_stats([None, None, ExtractionAgreement.BOTH_AGREE])
    assert stats == ReviewStats(
        question_count=3,
        auto_ingest_count=1,
        pending_count=2,
        conflict_count=0,
        vision_only_count=0,
        text_only_count=0,
        vision_single_count=0,
    )


def test_stats_of_empty_document_is_all_zero() -> None:
    assert review_stats([]) == ReviewStats(0, 0, 0, 0, 0, 0, 0)


def test_stats_rejects_unknown_agreement_instead_of_misfiling_it() -> None:
    """未知取值必须炸出来（``KeyError``），不能静默算进某一档。"""
    with pytest.raises(KeyError):
        review_stats(["bogus"])  # type: ignore[list-item]


def test_stats_accepts_the_raw_enum_value_string() -> None:
    """``StrEnum`` 的字符串字面量与枚举成员同哈希——库里读出的裸值也能直接统计。"""
    raw = cast(ExtractionAgreement | None, "both_agree")
    assert review_stats([raw]) == review_stats([ExtractionAgreement.BOTH_AGREE])


@pytest.mark.parametrize("level", EXPECTED_ORDER)
def test_three_questions_of_one_level(level: ExtractionAgreement | None) -> None:
    """同等级三题：只有 ``both_agree`` 全部自动入库，其余一律三题待审（含 ``None``）。"""
    stats = review_stats([level] * 3)
    expected_auto = 3 if level is ExtractionAgreement.BOTH_AGREE else 0
    assert stats.question_count == 3
    assert stats.auto_ingest_count == expected_auto
    assert stats.pending_count == 3 - expected_auto


def test_stats_is_keyword_constructible_for_the_camel_projection() -> None:
    """``DocumentReviewStats(**asdict(stats))`` 是路由层的转换方式——字段名必须一一对上。"""
    import dataclasses

    payload = dataclasses.asdict(review_stats([ExtractionAgreement.BOTH_AGREE]))
    assert set(payload) == {
        "question_count",
        "auto_ingest_count",
        "pending_count",
        "conflict_count",
        "vision_only_count",
        "text_only_count",
        "vision_single_count",
    }


# ── 10d：漏题检查 ─────────────────────────────────────────────────────


def _diag_question(
    section_id: UUID, number: str, *, page: int = 1, agreement: ExtractionAgreement | None = None
) -> DiagnosticQuestion:
    return DiagnosticQuestion(
        id=uuid4(), section_id=section_id, number=number, page_number=page, agreement=agreement
    )


def test_parse_diagnostics_resolve_section_and_question_by_label_and_number() -> None:
    english, math = uuid4(), uuid4()
    q3 = _diag_question(english, "3")
    swallowed = ParseDiagnostic(DiagnosticKind.SWALLOWED_QUESTION, "英语部分", "3", 2, 40.0, "正确答案:")
    unknown_section = ParseDiagnostic(
        DiagnosticKind.UNRECOGNIZED_ANCHOR, "不存在的节", "1", 1, 10.0, "1.1.下列"
    )
    result = review_diagnostics(
        parse_diagnostics=[swallowed, unknown_section],
        sections=[(english, "英语部分"), (math, "数学部分")],
        questions=[q3],
        page_numbers=[1, 2],
        region_page_numbers=set(),
        has_text_result=True,
    )
    assert [(d.kind, d.section_id, d.question_id, d.page_number) for d in result] == [
        ("unrecognized_anchor", None, None, 1),
        ("swallowed_question", english, q3.id, 2),
    ]


def test_vision_extra_only_when_a_text_layer_result_exists() -> None:
    section = uuid4()
    extra = _diag_question(section, "9", page=3, agreement=ExtractionAgreement.VISION_ONLY)
    agreed = _diag_question(section, "1", agreement=ExtractionAgreement.BOTH_AGREE)

    def run(*, has_text_result: bool) -> list[tuple[str, UUID | None, str | None]]:
        result = review_diagnostics(
            parse_diagnostics=[],
            sections=[(section, "第一部分")],
            questions=[extra, agreed],
            page_numbers=[1, 2, 3],
            region_page_numbers=set(),
            has_text_result=has_text_result,
        )
        return [(d.kind, d.question_id, d.section_label) for d in result]

    assert run(has_text_result=True) == [("vision_extra", extra.id, "第一部分")]
    assert run(has_text_result=False) == []


def test_pages_without_boxes_are_reported_only_once_any_question_has_a_box() -> None:
    def run(region_page_numbers: set[int]) -> list[tuple[str, int]]:
        result = review_diagnostics(
            parse_diagnostics=[],
            sections=[],
            questions=[],
            page_numbers=[1, 2, 3],
            region_page_numbers=region_page_numbers,
            has_text_result=True,
        )
        return [(d.kind, d.page_number) for d in result]

    assert run({2}) == [("page_without_boxes", 1), ("page_without_boxes", 3)]
    # 全卷一个框都没有（10d 之前上传的文档）：不报，否则每一页都是噪音。
    assert run(set()) == []
