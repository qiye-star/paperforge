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
"""

from __future__ import annotations

from enum import StrEnum

from jianti_domains.enums import DocumentStatus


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
