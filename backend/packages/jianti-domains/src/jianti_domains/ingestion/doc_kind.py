"""文档类型判定——docs/rebuild/08b §七：把「有没有答案」当文档级属性，不是题目级异常。

朴素的校验规则在纯试卷上会出错：两路的答案字段都是空，按字面算「一致」会静默入库一堆
无答案的题；按「缺失」算则全部转人工，退回手工审的老问题。``detect_content_kind()`` 把
这件事从校验规则里剥离出来，单独判定一次，交叉校验层（``crossvalidate.py``）据此决定
是否豁免答案/解析字段。

## 阈值为什么这么宽松

实测于 ``docs/pdf_test``（08b 文档 §7.1，"答案解析/参考答案/正确答案" 命中次数）：

| | 2020 | 2021 | 2022 | 2023 | 2024 |
|---|---|---|---|---|---|
| 试卷 | 0 | 0 | 0 | 0 | 2 |
| 答案卷 | 68 | 69 | 64 | 71 | 47 |

两类文档的命中次数差了一到两个数量级，阈值可以设得很宽松（``max(3, question_count *
0.3)``）而不用担心误判——纯试卷命中数恒为个位数，答案卷命中数至少是题目数的三成。
"""

from __future__ import annotations

import re
from typing import Final

from jianti_domains.enums import ContentKind

#: 答案区/解析区的锚点关键词——与 ``jianti_domains.ingestion.prompts`` 的提示词、
#: 08b 文档 §7.1 的实测口径一致，不做同义词扩展：扩大关键词集合会改变已经验证过的
#: 阈值含义，若要调整应该重新用 docs/pdf_test 跑一遍命中次数表。
ANSWER_MARKER: Final = re.compile(r"答案解析|参考答案|正确答案")


def detect_content_kind(text: str, question_count: int) -> ContentKind:
    """判定一份文档是「有答案」「纯题目」还是「仅答案」。

    ``text`` 是路径 A 重建出的全文文字层（跨页拼接，顺序不重要——这里只统计关键词命中
    次数，不关心位置）；``question_count`` 是路径 A 解析出的题目总数（不是视觉路径的，
    因为这个函数的调用时机是路径 A 解析完成之后、视觉调用发起之前，见 08b 文档 §5：
    视觉侧只是「再确认」这个判定，不是判定本身的输入）。

    ``question_count == 0`` 归为 ``ANSWERS_ONLY``——一份没有识别出任何题目结构、但字里
    行间全是答案/解析内容的文档，最典型的情形是独立的答案卷（题目本体在另一份文件里）。
    """
    if question_count == 0:
        return ContentKind.ANSWERS_ONLY
    hits = len(ANSWER_MARKER.findall(text))
    if hits >= max(3, question_count * 0.3):
        return ContentKind.WITH_ANSWERS
    return ContentKind.QUESTIONS_ONLY
