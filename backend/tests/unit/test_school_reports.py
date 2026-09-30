"""学校级报表纯计算（阶段 14 C4）：比率取整、完成率、平均得分率、分数分布、薄弱知识点、掌握矩阵。"""

from __future__ import annotations

from decimal import Decimal
from uuid import uuid4

import pytest

from jianti_domains.enums import SubmissionStatus
from jianti_domains.teaching.analytics import WEAK_RATE_THRESHOLD
from jianti_domains.teaching.school_reports import (
    DISTRIBUTION_LOWER_BOUNDS,
    SUBMITTED_STATUSES,
    CellScore,
    GradedTotal,
    average_rate,
    bucket_bounds,
    completion_rate,
    distribution,
    mastery_matrix,
    ratio,
    round_rate,
    tag_rates,
    weak_tags,
)

D = Decimal


def test_round_rate_is_half_up_at_four_places() -> None:
    assert round_rate(D("0.66665")) == D("0.6667")
    assert round_rate(D("0.66664")) == D("0.6666")
    assert round_rate(D("1")) == D("1.0000")


def test_ratio_returns_none_when_denominator_not_positive() -> None:
    assert ratio(0, 0) is None
    assert ratio(D("3"), D("0")) is None
    assert ratio(D("1"), D("-1")) is None
    assert ratio(0, 5) == D("0.0000")  # 分母有效、分子 0 → 0，不是 None
    assert ratio(2, 3) == D("0.6667")


def test_completion_and_average_rate() -> None:
    assert completion_rate(submitted=3, assigned=4) == D("0.7500")
    assert completion_rate(submitted=0, assigned=0) is None
    # Σ得分/Σ满分，不是各人得分率的平均：(30+10)/(30+100) ≠ (1+0.1)/2
    assert average_rate(earned=D("40"), maximum=D("130")) == D("0.3077")
    assert average_rate(earned=D("0"), maximum=D("0")) is None


def test_submitted_statuses_exclude_only_assigned_and_in_progress() -> None:
    assert set(SubmissionStatus) - SUBMITTED_STATUSES == {
        SubmissionStatus.ASSIGNED,
        SubmissionStatus.IN_PROGRESS,
    }


def test_default_bucket_bounds() -> None:
    assert DISTRIBUTION_LOWER_BOUNDS == (0, 60, 70, 80, 90)
    assert bucket_bounds() == ((0, 59), (60, 69), (70, 79), (80, 89), (90, 100))


@pytest.mark.parametrize("bad", [(), (10, 60), (0, 60, 60), (0, 70, 60)])
def test_bucket_bounds_rejects_invalid_config(bad: tuple[int, ...]) -> None:
    with pytest.raises(ValueError):
        bucket_bounds(bad)


def test_distribution_edges_fall_in_the_upper_bucket() -> None:
    totals = [
        GradedTotal(D("0"), D("100")),  # 0 → 0-59
        GradedTotal(D("59.99"), D("100")),  # 0-59
        GradedTotal(D("60"), D("100")),  # 恰好 60 → 60-69
        GradedTotal(D("69"), D("100")),  # 60-69
        GradedTotal(D("7"), D("10")),  # 70 → 70-79
        GradedTotal(D("8"), D("10")),  # 80-89
        GradedTotal(D("89.99"), D("100")),  # 80-89
        GradedTotal(D("90"), D("100")),  # 90-100
        GradedTotal(D("100"), D("100")),  # 满分 → 90-100
        GradedTotal(D("5"), D("0")),  # 满分为 0 → 不计
    ]
    got = {bucket.label: bucket.count for bucket in distribution(totals)}
    assert got == {"0-59": 2, "60-69": 2, "70-79": 1, "80-89": 2, "90-100": 2}


def test_distribution_empty_keeps_all_buckets_with_zero() -> None:
    result = distribution([])
    assert [bucket.count for bucket in result] == [0, 0, 0, 0, 0]
    assert [bucket.label for bucket in result] == ["0-59", "60-69", "70-79", "80-89", "90-100"]


def test_distribution_honours_custom_bounds() -> None:
    result = distribution([GradedTotal(D("50"), D("100")), GradedTotal(D("49"), D("100"))], (0, 50))
    assert [(b.label, b.count) for b in result] == [("0-49", 1), ("50-100", 1)]


def _cell(cls, tags, earned, maximum) -> CellScore:
    return CellScore(class_id=cls, tags=tuple(tags), earned=D(earned), maximum=D(maximum))


def test_tag_rates_sort_weakest_first_and_none_last() -> None:
    a = uuid4()
    cells = [
        _cell(a, ["代数"], "9", "10"),
        _cell(a, ["几何", "应用题"], "3", "10"),
        _cell(a, ["空"], "0", "0"),
    ]
    rows = tag_rates(cells)
    assert [row.tag for row in rows] == ["几何", "应用题", "代数", "空"]
    assert rows[-1].rate is None and rows[-1].weak is False
    assert rows[0].rate == D("0.3000") and rows[0].weak is True
    assert rows[2].weak is False


def test_weak_threshold_is_strict_and_compares_unrounded() -> None:
    a = uuid4()
    assert WEAK_RATE_THRESHOLD == D("0.7")
    # 恰好 0.7 不算薄弱
    assert weak_tags([_cell(a, ["x"], "7", "10")]) == ()
    # 0.69996 取整成 0.7000，但未取整 < 0.7 → 仍算薄弱
    (row,) = weak_tags([_cell(a, ["y"], "6.9996", "10")])
    assert row.rate == D("0.7000") and row.weak is True


def test_weak_tags_limited_and_ordered() -> None:
    a = uuid4()
    cells = [_cell(a, [f"t{i:02d}"], str(i), "20") for i in range(15)]  # 率 0.00 .. 0.70
    rows = weak_tags(cells, limit=10)
    assert [row.tag for row in rows] == [f"t{i:02d}" for i in range(10)]
    assert len(weak_tags(cells)) == 10  # 默认上限 10（第 14 项 0.70 不算薄弱）


def test_mastery_matrix_is_sparse_with_null_cells() -> None:
    a, b, c = uuid4(), uuid4(), uuid4()
    cells = [
        _cell(a, ["代数"], "8", "10"),
        _cell(a, ["几何"], "2", "10"),
        _cell(b, ["代数"], "4", "10"),
        _cell(uuid4(), ["代数"], "10", "10"),  # 不在 class_ids 里 → 忽略
    ]
    matrix = mastery_matrix(cells, [a, b, c])
    assert matrix.tags == ("几何", "代数")  # 全校合计：几何 0.2 < 代数 (8+4)/20=0.6
    rows = {row.class_id: row.cells for row in matrix.rows}
    assert [row.class_id for row in matrix.rows] == [a, b, c]
    assert [(cell.tag, cell.rate) for cell in rows[a]] == [("几何", D("0.2000")), ("代数", D("0.8000"))]
    assert [cell.rate for cell in rows[b]] == [None, D("0.4000")]  # 二班没做几何 → None 而不是 0
    assert [cell.rate for cell in rows[c]] == [None, None]
    assert rows[b][1].weak is True and rows[a][1].weak is False
    assert rows[b][0].earned == 0 and rows[b][0].maximum == 0


def test_mastery_matrix_empty() -> None:
    a = uuid4()
    matrix = mastery_matrix([], [a])
    assert matrix.tags == () and matrix.rows[0].cells == ()
