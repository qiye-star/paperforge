"""审核复合视图（``GET /documents/{id}/review``）的**纯逻辑**：题目排序与状态条统计。

从 ``docs/rebuild/10`` §2.4b（顶部状态条的文案与数字）与
``docs/plan/10-教师端-导入与审核-实施计划.md`` §1.5（``DocumentReviewOut`` 的形状）落地。
零 IO、零框架依赖——输入就是已经查出来的「一致性等级 + 题号 + 题目 id」，因此
``tests/unit/`` 里断网就能覆盖全部五个等级与「没有 variant 行」这一种缺失态。

**为什么排序与统计不能写进路由**：它们是产品规则（哪一类题先审、状态条上那几个数字怎么
数），不是取数。放在这里可以直接对着一份手写的小数组穷举断言，不需要起 SQLite/MinIO。
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Final
from uuid import UUID

from jianti_domains.enums import ExtractionAgreement
from jianti_domains.ingestion.integrity import is_valid_question_number

#: 审核列表的排序权重——**数字越小越靠前**，``both_agree`` 恒为最后一名。
#:
#: 中间三档（``vision_only``/``text_only``/``vision_single``）的先后在文档里没有规定，
#: 这里按「审核负担」排：两条路径明确不一致的 ``conflict`` 最需要人工逐字段裁决，排最前；
#: 单侧独有（``vision_only``/``text_only``）次之，按「视觉 → 文字」的顺序（视觉是主路径）；
#: 整份文档降级（``vision_single``，全部题目都要人工确认，没有任何可对照的另一路）排在其后；
#: ``None``（**没有 question_extraction_variants 行**——人工补题、变式题这类非管道产出，
#: 或用例里未种 variant 的行）没有任何可展示的一致性信息，排在降级之后、自动入库之前。
#:
#: 这是一个**全序**：五个等级 + ``None`` 恰好一一对应 ``range(6)``，不存在并列权重；
#: 同一档内再由 ``review_sort_key`` 的题号/题目 id 决定先后。
REVIEW_AGREEMENT_RANK: Final[Mapping[ExtractionAgreement | None, int]] = {
    ExtractionAgreement.CONFLICT: 0,
    ExtractionAgreement.VISION_ONLY: 1,
    ExtractionAgreement.TEXT_ONLY: 2,
    ExtractionAgreement.VISION_SINGLE: 3,
    None: 4,
    ExtractionAgreement.BOTH_AGREE: 5,
}


def review_rank(agreement: ExtractionAgreement | None) -> int:
    """一致性等级 → 排序权重（见 ``REVIEW_AGREEMENT_RANK``）。"""
    return REVIEW_AGREEMENT_RANK[agreement]


def _number_sort_key(number: str) -> tuple[int, int, str]:
    """题号排序键：合法题号按**数值**排（``"2"`` 在 ``"10"`` 前），非法题号统一排在后面、

    按原文字典序。``questions.number`` 是字符串列——直接按字符串排会得到 ``"10"`` < ``"2"``
    这种反直觉的顺序；而非法题号（如 ``"5-1"``）没有数值可比较，用原文兜底，保证键仍然是
    全序（``(1, 0, number)`` 与合法档的 ``(0, int, "")`` 不冲突）。
    """
    if is_valid_question_number(number):
        return (0, int(number), "")
    return (1, 0, number)


def review_sort_key(
    agreement: ExtractionAgreement | None, number: str, question_id: UUID
) -> tuple[int, int, int, str, str]:
    """一道审核题目的排序键（可直接喂给 ``sorted(key=...)``）。

    四段：一致性权重 → 题号（``_number_sort_key`` 的两段，合法档按数值）→ 题目 id 字符串。
    最后一段是**稳定性兜底**——同一节内 ``(section_id, number)`` 唯一，理论上题号已经足够；
    但如果传入的行有重复（比如调用方漏了分节过滤），id 让顺序仍然确定，不随查询返回顺序抖动。
    """
    return (review_rank(agreement), *_number_sort_key(number), str(question_id))


@dataclass(frozen=True, slots=True)
class ReviewStats:
    """状态条的那几个数字（``docs/rebuild/10`` §2.4b 的 ``68 题 · 自动入库 44 · 待审 24``）。

    除 ``pending_count`` 外的六个计数与一致性等级一一对应；``pending_count`` 是**其余全部**
    ——``question_count - auto_ingest_count``。理由：``both_agree``（两路一致）是唯一会被
    管道自动入库 ``approved`` 的等级（见 ``jianti_domains.ingestion.review.decide_review``），
    其余四档与「没有 variant 行」（``None``）都要人工确认。把 ``None`` 算进
    ``pending_count`` 是刻意的：人工补题这类没有 variant 行的题目同样要审，只是它在状态条
    上没有单独一档可展示（前端只按冲突/仅视觉/仅文字三档展开，见规格 §2.4b 的括号）。
    """

    question_count: int
    auto_ingest_count: int
    pending_count: int
    conflict_count: int
    vision_only_count: int
    text_only_count: int
    vision_single_count: int


def review_stats(agreements: Sequence[ExtractionAgreement | None]) -> ReviewStats:
    """按一致性等级统计一份文档的题目——``None`` 表示该题没有 variant 行。

    输入是**每道题一条**等级（含 ``None``），不是去重后的等级集合；调用方对每道题取
    「管道记录的那一行 variant」的 ``agreement``（两条 variant 行取值相同，见
    ``jianti_adapters.ingestion.repository``），没有 variant 行就传 ``None``。
    """
    counts: dict[ExtractionAgreement | None, int] = {level: 0 for level in REVIEW_AGREEMENT_RANK}
    for agreement in agreements:
        counts[agreement] += 1  # 未知取值直接 KeyError，不静默丢进某一档
    question_count = len(agreements)
    auto_ingest_count = counts[ExtractionAgreement.BOTH_AGREE]
    return ReviewStats(
        question_count=question_count,
        auto_ingest_count=auto_ingest_count,
        pending_count=question_count - auto_ingest_count,
        conflict_count=counts[ExtractionAgreement.CONFLICT],
        vision_only_count=counts[ExtractionAgreement.VISION_ONLY],
        text_only_count=counts[ExtractionAgreement.TEXT_ONLY],
        vision_single_count=counts[ExtractionAgreement.VISION_SINGLE],
    )
