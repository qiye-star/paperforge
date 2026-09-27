"""自动框（``question_regions`` 的 ``auto_*`` 行）重新识别时的替换规则——docs/rebuild/10d §1.2 + 10e §2.2。

纯逻辑：输入是这一次识别算出的框（``RegionDraft``，带 ``part``）与该题已经有 ``manual`` 框的 part 集合，
输出每个 part 该怎么处理。SQL 在 ``jianti_adapters.ingestion.repository._replace_auto_regions``。
"""

from __future__ import annotations

from collections.abc import Collection, Mapping, Sequence

from jianti_domains.enums import RegionPart
from jianti_domains.ingestion.ports import RegionDraft


def plan_region_replacement(
    drafts: Sequence[RegionDraft], manual_parts: Collection[RegionPart]
) -> Mapping[RegionPart, tuple[RegionDraft, ...]]:
    """每个要替换的 part → 删掉它的 ``auto_*`` 行之后要插入的框（可能为空元组 = 只删不插）。

    - ``drafts`` 为空：这一次识别没有位置数据（视觉独有、扫描件、10d 之前上传的文档）——**哪个 part 都不动**，
      不能因为这次没算出位置就抹掉上一次的框（10d 的既有规则）。
    - 某个 part 已有 ``manual`` 框（教师画过或拖过）：这个 part 整段不动，另一个 part 照常替换（决策 35——
      教师拖过题框不妨碍答案区跟着重新识别更新，反之亦然）。
    - 其余 part：以这一次的结果为准。这一次该 part 没有框（比如路径 A 这次没认出答案区）就只删不插。

    不在返回值里的 part = 不动。
    """
    if not drafts:
        return {}
    return {
        part: tuple(draft for draft in drafts if draft.part is part)
        for part in RegionPart
        if part not in manual_parts
    }


def main_box_region(plan: Mapping[RegionPart, tuple[RegionDraft, ...]]) -> RegionDraft | None:
    """题目主框（``questions.bbox``）要同步成的那个框：**只跟题面的首个框**（10e §2.2）——答案区永远不是主框。

    题面这个 part 不替换（有 ``manual``）或这次没有题面框时返回 ``None``，主框不动。
    """
    question_regions = plan.get(RegionPart.QUESTION, ())
    return question_regions[0] if question_regions else None
