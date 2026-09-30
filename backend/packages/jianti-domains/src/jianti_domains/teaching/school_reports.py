"""学校级报表的纯计算（docs/plan/14 Wave C · C4，规格 docs/rebuild/14 §3.4）。

只做算术与聚合，**零 IO**：取数（哪些提交算「已评」、租户范围、日期范围）由
``jianti_adapters.teaching.school_report_repository`` 负责，这里只吃它整理好的数字。

口径（与 13 的班级报表同源：``analytics.build_report``）：

- **完成率** = 已交提交数 / 布置提交数（``SUBMITTED_STATUSES``：已交及之后的所有状态）；分母为 0 → ``None``。
- **平均得分率** = Σ得分 / Σ满分（对已评 ``reviewed``/``published`` 的提交求和，**不是**各人得分率的平均）；
  分母为 0 → ``None``。
- **分数分布** 按每份已评提交的得分率 ×100 落桶（``DISTRIBUTION_LOWER_BOUNDS``，可配置；默认 0-59 / 60-69 /
  70-79 / 80-89 / 90-100，右端闭合到 100）。分桶用整数交叉相乘比较（``earned*100 >= lower*maximum``），
  不经过除法，所以恰好 60% 一定落在 60-69 桶。满分为 0 的提交不进分布。
- **掌握度** 按（班级 × 知识点）：一个「格子」是一个班在一份作业的一道题上的（得分和，满分和 = 题满分 ×
  已评份数）；知识点取作业快照里的标签。没有数据的格子 ``rate = None``（不是 0）。
- 所有比率四舍五入到 4 位小数（``ROUND_HALF_UP``，``Decimal`` 全程，不经过 ``float``）；薄弱判定用**未取整**的
  比率与 ``WEAK_RATE_THRESHOLD`` 比较（严格小于）。
"""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from decimal import ROUND_HALF_UP, Decimal
from typing import Final
from uuid import UUID

from jianti_domains.enums import SubmissionStatus
from jianti_domains.teaching.analytics import WEAK_RATE_THRESHOLD

#: 「已交」：学生交卷之后的所有状态（``assigned``/``in_progress`` 之外）。
SUBMITTED_STATUSES: Final = frozenset(
    {
        SubmissionStatus.SUBMITTED,
        SubmissionStatus.AI_GRADING,
        SubmissionStatus.AI_GRADED,
        SubmissionStatus.REVIEWED,
        SubmissionStatus.PUBLISHED,
    }
)

#: 分数分布各桶的下界（得分率 ×100，含）。上界 = 下一个桶的下界（不含）；最后一个桶含 100。
DISTRIBUTION_LOWER_BOUNDS: Final[tuple[int, ...]] = (0, 60, 70, 80, 90)

#: 概览里「薄弱知识点」最多列几个。
WEAK_TAG_LIMIT: Final = 10

_ZERO: Final = Decimal("0")
_RATE_QUANTUM: Final = Decimal("0.0001")


def round_rate(value: Decimal) -> Decimal:
    """比率取 4 位小数（半入）。"""
    return value.quantize(_RATE_QUANTUM, rounding=ROUND_HALF_UP)


def ratio(numerator: Decimal | int, denominator: Decimal | int) -> Decimal | None:
    """``numerator / denominator`` 取 4 位；分母 ``<= 0`` → ``None``（没有数据，不是 0）。"""
    if denominator <= 0:
        return None
    return round_rate(Decimal(numerator) / Decimal(denominator))


def completion_rate(*, submitted: int, assigned: int) -> Decimal | None:
    return ratio(submitted, assigned)


def average_rate(*, earned: Decimal, maximum: Decimal) -> Decimal | None:
    """Σ得分 / Σ满分。"""
    return ratio(earned, maximum)


# ── 分数分布 ────────────────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class GradedTotal:
    """一份已评提交的得分合计（得分已按题夹在 ``[0, 题满分]``；``maximum`` = 作业各题满分之和）。"""

    earned: Decimal
    maximum: Decimal


@dataclass(frozen=True, slots=True)
class DistributionBucket:
    label: str
    #: 得分率 ×100 的下界（含）与上界（含；最后一桶 = 100，其余 = 下一桶下界 - 1）。
    lower: int
    upper: int
    count: int


def bucket_bounds(lower_bounds: Sequence[int] = DISTRIBUTION_LOWER_BOUNDS) -> tuple[tuple[int, int], ...]:
    """``(lower, upper)`` 闭区间列表。要求下界严格递增且从 0 起。"""
    if (
        not lower_bounds
        or lower_bounds[0] != 0
        or any(b >= a for a, b in zip(lower_bounds[1:], lower_bounds, strict=False))
    ):
        raise ValueError("lower_bounds must start at 0 and be strictly increasing")
    uppers = [bound - 1 for bound in lower_bounds[1:]] + [100]
    return tuple(zip(lower_bounds, uppers, strict=True))


def distribution(
    totals: Iterable[GradedTotal], lower_bounds: Sequence[int] = DISTRIBUTION_LOWER_BOUNDS
) -> tuple[DistributionBucket, ...]:
    """每份已评提交落一个桶；满分 ``<= 0`` 的不计。空输入 → 各桶计数 0（桶本身总在）。"""
    bounds = bucket_bounds(lower_bounds)
    counts = [0] * len(bounds)
    for total in totals:
        if total.maximum <= 0:
            continue
        scaled = total.earned * 100
        index = 0
        for position, lower in enumerate(lower_bounds):
            if scaled >= lower * total.maximum:
                index = position
        counts[index] += 1
    return tuple(
        DistributionBucket(label=f"{lower}-{upper}", lower=lower, upper=upper, count=count)
        for (lower, upper), count in zip(bounds, counts, strict=True)
    )


# ── 知识点掌握 ──────────────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class CellScore:
    """一个班在一份作业一道题上的合计：``earned`` = 各已评提交该题（夹住的）得分和，``maximum`` = 题满分 ×
    已评份数。``tags`` 取自作业快照。"""

    class_id: UUID
    tags: tuple[str, ...]
    earned: Decimal
    maximum: Decimal


@dataclass(frozen=True, slots=True)
class TagRate:
    tag: str
    earned: Decimal
    maximum: Decimal
    #: ``None`` = 没有可算的数据（分母为 0）。
    rate: Decimal | None
    weak: bool


@dataclass(frozen=True, slots=True)
class MasteryRow:
    class_id: UUID
    #: 与 ``MasteryMatrix.tags`` 逐列对齐；没有数据的格子 ``rate = None``。
    cells: tuple[TagRate, ...]


@dataclass(frozen=True, slots=True)
class MasteryMatrix:
    tags: tuple[str, ...]
    rows: tuple[MasteryRow, ...]


def _tag_rate(tag: str, earned: Decimal, maximum: Decimal) -> TagRate:
    exact = earned / maximum if maximum > 0 else None
    return TagRate(
        tag=tag,
        earned=earned,
        maximum=maximum,
        rate=None if exact is None else round_rate(exact),
        weak=exact is not None and exact < WEAK_RATE_THRESHOLD,
    )


def _sums_by_tag(cells: Iterable[CellScore]) -> dict[str, tuple[Decimal, Decimal]]:
    totals: dict[str, tuple[Decimal, Decimal]] = {}
    for cell in cells:
        for tag in cell.tags:
            earned, maximum = totals.get(tag, (_ZERO, _ZERO))
            totals[tag] = (earned + cell.earned, maximum + cell.maximum)
    return totals


def _tag_sort_key(row: TagRate) -> tuple[bool, Decimal, str]:
    # 未取整比率升序（用取整后的值排序在 4 位内并列时靠名字兜底，足够稳定），没有数据的排最后。
    return (row.rate is None, row.rate if row.rate is not None else _ZERO, row.tag)


def tag_rates(cells: Iterable[CellScore]) -> tuple[TagRate, ...]:
    """全部知识点的合计，正确率升序、没有数据的排最后、同率按名字码位。"""
    return tuple(
        sorted((_tag_rate(tag, e, m) for tag, (e, m) in _sums_by_tag(cells).items()), key=_tag_sort_key)
    )


def weak_tags(cells: Iterable[CellScore], limit: int = WEAK_TAG_LIMIT) -> tuple[TagRate, ...]:
    """正确率 **<** ``WEAK_RATE_THRESHOLD`` 的知识点，最弱在前，至多 ``limit`` 个。"""
    return tuple(row for row in tag_rates(cells) if row.weak)[:limit]


def mastery_matrix(cells: Sequence[CellScore], class_ids: Sequence[UUID]) -> MasteryMatrix:
    """班级 × 知识点热力矩阵。

    行 = ``class_ids`` 的顺序（没有数据的班也有一行，格子全是 ``None``）；
    列 = 出现过的知识点，按全校合计正确率
    升序（最弱在左）。不在 ``class_ids`` 里的班的格子被忽略。
    """
    wanted = set(class_ids)
    in_scope = [cell for cell in cells if cell.class_id in wanted]
    columns = tuple(row.tag for row in tag_rates(in_scope))
    per_class: dict[UUID, list[CellScore]] = defaultdict(list)
    for cell in in_scope:
        per_class[cell.class_id].append(cell)
    rows: list[MasteryRow] = []
    for class_id in class_ids:
        sums = _sums_by_tag(per_class.get(class_id, ()))
        rows.append(
            MasteryRow(
                class_id=class_id,
                cells=tuple(_tag_rate(tag, *sums.get(tag, (_ZERO, _ZERO))) for tag in columns),
            )
        )
    return MasteryMatrix(tags=columns, rows=tuple(rows))


__all__ = [
    "DISTRIBUTION_LOWER_BOUNDS",
    "SUBMITTED_STATUSES",
    "WEAK_TAG_LIMIT",
    "CellScore",
    "DistributionBucket",
    "GradedTotal",
    "MasteryMatrix",
    "MasteryRow",
    "TagRate",
    "average_rate",
    "bucket_bounds",
    "completion_rate",
    "distribution",
    "mastery_matrix",
    "ratio",
    "round_rate",
    "tag_rates",
    "weak_tags",
]
