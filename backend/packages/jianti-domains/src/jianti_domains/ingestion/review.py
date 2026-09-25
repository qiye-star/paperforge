"""题目审核状态的**唯一**决策点。

``decide_review()`` 是整个代码库里唯一允许决定一道题 ``status``/``needs_human_review``/
``answer_status`` 的地方——不是约定，是硬边界：08/08b 的其余模块（``prompts.py`` 生成的
提示词、``schema.py`` 的 ``ParsedQuestion``）都不携带这三个字段的任何形式，模型的原始输出
也从不被问及"这道题要不要人工复核"，正是为了让这个判断只能从这一个函数出来。

## 为什么不能让模型自报 needsHumanReview

旧提示词（``lib/document-extraction.ts``）曾经让模型自己输出 ``needsHumanReview`` 布尔值，
规则写的是"文字缺失、答案不完整、关联或框选存疑时必须为 true"——这类模糊条件在实测里几乎
总是成立，模型的自报因此**默认偏向 true**。08b 落地双路交叉校验后，如果继续读这个字段，
即使两条路径（文本层 + 视觉）完全一致，只要其中一条模型自己心虚地标了 true，这道题也进不了
"两路一致即自动入库"的快速通道——结果是自动入库审批出的题目数量趋近于零，双路校验这个
投入直接打了水漂。08 起提示词（见 ``jianti_domains.ingestion.prompts``）已经不再要求模型
输出这个字段，改用 confidence 表达不确定性；本模块负责把 confidence 以外的、系统真正关心
的信号（agreement）翻译成审核状态。

## 两个 agreement 分支

- ``ExtractionAgreement.VISION_SINGLE``：08 阶段唯一会传入的值——只有单路视觉抽取，没有
  第二条路径可以交叉校验，因此**恒为** ``PENDING`` + ``needs_human_review=True``，题目
  一律落进人工复核队列。
- ``ExtractionAgreement.BOTH_AGREE``：08b 才会出现——文本层与视觉两条独立路径的抽取结果
  一致，因此**自动入库**：``APPROVED`` + ``needs_human_review=False``。
- 其余取值（``CONFLICT``/``VISION_ONLY``/``TEXT_ONLY``，08b 引入）与 ``VISION_SINGLE`` 同一
  归宿：不是"两路一致"就一律 ``PENDING`` + 人工复核，不需要在这里为每个分支单独列一条
  规则——"两路一致"是唯一的自动入库条件，其余情况的处理方式完全相同。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Final

from jianti_domains.enums import AnswerStatus, ExtractionAgreement, QuestionStatus
from jianti_domains.ingestion.schema import ParsedQuestion


@dataclass(frozen=True, slots=True)
class ReviewDecision:
    """``decide_review()`` 的返回值——题目落库时这三个字段要写成什么。"""

    status: QuestionStatus
    needs_human_review: bool
    answer_status: AnswerStatus


#: 唯一触发自动入库的一致性结论。今天只有一个成员，但写成集合（而不是单个值的相等比较）
#: 是为了让"自动入库的条件是什么"这句话本身就是可读的代码，未来如果产品决定放宽（例如
#: 允许 ``VISION_ONLY`` 在高 confidence 下也自动入库）只需要改这一行常量，不需要改分支
#: 结构。
_AUTO_INGEST: Final = frozenset({ExtractionAgreement.BOTH_AGREE})


def decide_review(agreement: ExtractionAgreement, question: ParsedQuestion) -> ReviewDecision:
    """题目审核状态的**唯一**决策点。

    08 恒传 vision_single（单路视觉），因此全部 pending + needs_human_review。
    08b 接管的就是这一个函数：交叉校验一致（both_agree）才自动入库。
    08b §六：不要用模型自报的 needsHumanReview——它缺省即为 true，
    会导致「自动入库 approve 零题」。

    ``answer_status`` 与 ``agreement`` 无关，只看 ``question.answer`` 本身是否为空/纯
    空白——决策 21：questions_only 文档入库的题目标记 missing，与是否需要人工复核是两个
    独立的维度（一道题可以是"两路一致、已自动入库、但答案缺失待补录"）。
    """
    auto_ingest = agreement in _AUTO_INGEST
    status = QuestionStatus.APPROVED if auto_ingest else QuestionStatus.PENDING
    answer_status = AnswerStatus.MISSING if not question.answer.strip() else AnswerStatus.PRESENT
    return ReviewDecision(
        status=status,
        needs_human_review=not auto_ingest,
        answer_status=answer_status,
    )
