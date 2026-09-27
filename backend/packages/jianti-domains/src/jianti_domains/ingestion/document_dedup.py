"""原卷去重判定——``POST /documents`` 按 ``tenant_id + checksum`` 查重时唯一的决策点。

## 为什么谓词是 ``status != 'failed'`` 而不是"未删除"

``documents`` 表**没有软删除标记**。两种删除语义都不是"删行"：

- ``with_questions`` 是硬删除（行真的没了，外键级联）；
- ``source_only`` 只把 ``original_key`` 置空并写 ``source_removed_at``，题目与页面行全部
  保留（见 ``jianti_api.files_acl._authorize_document_key`` 对同一个字段的判断）。

所以"一份被 ``source_only`` 移除过来源的文档仍然应该参与去重"——它的题目还在题库里，同一份
PDF 再传一次必须落回原文档，否则同一份卷子会在题库里长出第二套题。这是 brief 明确裁定的
简化：**判定谓词就是 ``tenant_id + checksum + status != 'failed'``**，三条，不多不少。

## 为什么 ``failed`` 要重新建行

``failed`` 是一次坏掉的识别尝试的终态。挡住它会让教师陷入"同一份 PDF 永远传不进来"——
查重命中一个已经失败的文档，返回它的 id，而那条文档的 ``status`` 就是 ``failed``，前端无论
如何重试都推不动它。重新建一行让这次上传有一次干净的机会。

纯函数，零 IO，不 import SQLAlchemy——``DocumentStatus | None`` 由调用方从查出来的 ORM 行
翻译而来（``None`` 表示该租户下没有同 checksum 的非 failed 行）。

## 10f：同名与同内容（决策 40/41，``docs/rebuild/10f`` §二、§三）

checksum 只认「同一个文件」。另存一次、改了 PDF 属性的副本字节不同，要靠另外两道：

- ``document_name_key``：注册时按文件名拦（原卷与页图都还没传）；
- ``page_fingerprint`` + ``match_document_content``：第一次入队时按逐页文字层拦（还没调模型）。
"""

from __future__ import annotations

import hashlib
import re
import unicodedata
from collections.abc import Sequence
from dataclasses import dataclass
from enum import StrEnum
from typing import Final

from jianti_domains.enums import DocumentStatus
from jianti_domains.text_compare import normalize_text


class DocumentDedupDecision(StrEnum):
    """``POST /documents`` 查重后的两种走向。"""

    #: 该租户下没有可复用的行（不存在，或只存在 ``failed`` 的）——插入一行新的。
    CREATE = "create"
    #: 命中一份非 ``failed`` 的同 checksum 文档——原样返回它的 id/status，不插入。
    REUSE = "reuse"


def decide_document_dedup(existing_status: DocumentStatus | None) -> DocumentDedupDecision:
    """``existing_status`` 是该租户下 ``checksum`` 相符的既有文档状态，``None`` 表示没有。

    调用方负责把查询收窄到 ``status != 'failed'``（见模块文档字符串），因此生产路径上不会
    传入 ``FAILED``——``FAILED`` 分支仍然显式处理，是为了让这个纯函数的输入域是完整枚举，
    单测可以逐值覆盖，而不是"先在外面过滤掉一个值，函数只在自己看见的子集上正确"。
    """
    if existing_status is None or existing_status is DocumentStatus.FAILED:
        return DocumentDedupDecision.CREATE
    return DocumentDedupDecision.REUSE


_PDF_SUFFIX: Final = re.compile(r"\.pdf$", re.IGNORECASE)
_SPACES: Final = re.compile(r"\s+")


def document_name_key(name: str) -> str:
    """同名比对用的键（决策 40）：NFKC → 去首尾空白与末尾 ``.pdf``（不分大小写）→ 空白压成一个
    → ``casefold``。

    「(1)」「- 副本」这类后缀**不去**：「模拟卷(2).pdf」可能是真正的第二套卷，改过名的副本交给内容查重。
    迁移 ``0012`` 里有一份冻结副本给存量行回填，改这里的规则要同时想清楚存量行怎么办。
    """
    folded = unicodedata.normalize("NFKC", name).strip()
    folded = _PDF_SUFFIX.sub("", folded).strip()
    return _SPACES.sub(" ", folded).casefold()


#: 一页归一化后少于这么多字，就当这一页没有可比的文字（封面、纯图页、扫描件）。
PAGE_TEXT_MIN_CHARS: Final = 20
#: 至少要有这么多页两边都有文字，才下「同一份卷」的判断——两三页的短文档不值得冒误判的险。
MIN_COMPARED_PAGES: Final = 3
#: 可比页里一致的比例达到这个值就算同一份卷（改过一两页的重导出版也拦得住，教师可以「仍然识别」）。
CONTENT_MATCH_RATIO: Final = 0.9


def page_fingerprint(text: str) -> str | None:
    """一页文字层（``pages.text_layer.text``）的指纹：``normalize_text`` 后不足 20 字返回 ``None``。"""
    folded = normalize_text(text)
    if len(folded) < PAGE_TEXT_MIN_CHARS:
        return None
    return hashlib.sha256(folded.encode("utf-8")).hexdigest()


@dataclass(frozen=True, slots=True)
class ContentMatch:
    matched_pages: int
    compared_pages: int


def match_document_content(
    new: Sequence[str | None], existing: Sequence[str | None]
) -> ContentMatch | None:
    """两份文档的逐页指纹是否说明它们是同一份卷（决策 41）。

    页数不同 → 不是（试卷卷与答案卷页数不同，本来就是两份文档）；两边都有文字的页不足 3 页 → 不下判断；
    其中一致的不足 90% → 不是。
    """
    if len(new) != len(existing):
        return None
    compared = [(a, b) for a, b in zip(new, existing, strict=True) if a is not None and b is not None]
    if len(compared) < MIN_COMPARED_PAGES:
        return None
    matched = sum(1 for a, b in compared if a == b)
    if matched / len(compared) < CONTENT_MATCH_RATIO:
        return None
    return ContentMatch(matched_pages=matched, compared_pages=len(compared))
