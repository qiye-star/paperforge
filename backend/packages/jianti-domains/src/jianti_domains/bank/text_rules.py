"""变式规则层用到的文本小工具（docs/rebuild/11 §3）。题干/选项的比较态直接用
``jianti_domains.text_compare.normalize_text``（旧 comparableStem，R23）——本模块不再定义
comparable_stem，也不要用 ``jianti_domains.bank.question_groups.comparable_stem``
（那是指纹专用的另一个函数，会额外去掉下划线）。
"""

from __future__ import annotations

import re

#: 规格 §2.2 的正则片段少了一个反斜杠（`r"(?<!\)\$"` 括号不配平），
#: 按旧实现 `/(?<!\\)\$/g` 的正确写法实现（R12）。
UNESCAPED_DOLLAR = re.compile(r"(?<!\\)\$")
#: 旧 question-variations.ts:86 的图形引用正则，比规格表「如图/见图/图中/图示」更宽（R11）。
FIGURE_REFERENCE = re.compile(r"(?:如|见|根据)(?:下|右|左)?图|图中|图示")


def js_length(value: str) -> int:
    """JS ``String.length``：UTF-16 码元数（astral 字符按代理对算 2）。"""
    return len(value.encode("utf-16-le")) // 2


def balanced_math(value: str) -> bool:
    """未被反斜杠转义的 `$` 个数是否为偶数（数学定界符配平）。"""
    return len(UNESCAPED_DOLLAR.findall(value)) % 2 == 0
