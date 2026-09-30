"""平台公共题库（docs/plan/14 D1，决策 E2，裁定 R5）的纯规则：合成文档的标识与命名、采纳批量上限。

零 IO。采纳的落库在 ``jianti_adapters.bank.public_bank``。

**合成文档**：采纳时把校本题复制进平台租户（``PLATFORM_TENANT_ID``，docs/rebuild/04 决策 1）。每一份**源文档**
对应平台租户里一份合成文档（``mime_type = PUBLIC_BANK_DOCUMENT_MIME``），源文档的每个节对应一个同序号的节——
同一份卷里采纳的几道题（含共用材料的小题）落在同一份合成文档里，材料与它的小题同文档，题图的对象 key 也都挂
在这份合成文档下（``files_acl`` 按文档归属授权，材料图与小题必须同文档）。

合成文档的名字**不带源文档名、不带学校**（``source_school`` 置空）：公共题对所有租户可见，源文档名常含校名，
会泄露来源租户。只保留学科、年级与年份 / 考试类型 / 地区 / 教材这些检索分面。
"""

from __future__ import annotations

from typing import Final

#: 平台公共题库合成文档的 ``documents.mime_type``（与变式题的 ``application/x-jianti-generated`` 同一做法）。
PUBLIC_BANK_DOCUMENT_MIME: Final[str] = "application/x-jianti-public"
PUBLIC_BANK_DOCUMENT_PREFIX: Final[str] = "公共题库"
#: 一次采纳请求最多的题数。
MAX_ADOPT_BATCH: Final[int] = 50
MAX_PUBLIC_DOCUMENT_NAME: Final[int] = 180


def public_document_name(subject: str | None, grade: str | None, year: int | None) -> str:
    """``公共题库 · 数学 · 初二 · 2024``；缺的项省略。"""
    parts = [PUBLIC_BANK_DOCUMENT_PREFIX]
    for value in (subject, grade, str(year) if year else None):
        text = (value or "").strip()
        if text:
            parts.append(text)
    return " · ".join(parts)[:MAX_PUBLIC_DOCUMENT_NAME]


def deduplicated_number(number: str, taken: set[str]) -> str:
    """源题题号在合成节里已被占用（源卷采纳后改过题号）时加后缀 ``（2）``、``（3）``……直到不冲突。"""
    if number not in taken:
        return number
    index = 2
    while f"{number}（{index}）" in taken:
        index += 1
    return f"{number}（{index}）"


__all__ = [
    "MAX_ADOPT_BATCH",
    "MAX_PUBLIC_DOCUMENT_NAME",
    "PUBLIC_BANK_DOCUMENT_MIME",
    "PUBLIC_BANK_DOCUMENT_PREFIX",
    "deduplicated_number",
    "public_document_name",
]
