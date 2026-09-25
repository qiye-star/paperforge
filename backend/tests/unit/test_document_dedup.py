"""``jianti_domains.ingestion.document_dedup`` 的单元测试。

去重谓词是 ``tenant_id + checksum + status != 'failed'``（brief 的裁定）。``documents``
表没有软删除标记——``source_only`` 删除只清 ``original_key`` 并写 ``source_removed_at``，
行本身还在（见 ``jianti_api.files_acl`` 的同款判断），所以被 ``source_only`` 移除过的文档
仍然参与去重。这条简化是刻意的，这里把它钉在测试里，免得后来者以为漏判了某种"已删除"状态。
"""

from __future__ import annotations

import pytest

from jianti_domains.enums import DocumentStatus
from jianti_domains.ingestion.document_dedup import (
    DocumentDedupDecision,
    decide_document_dedup,
)


def test_no_existing_document_creates_new() -> None:
    """该租户下没有同 checksum 的行——建一份新的。"""
    assert decide_document_dedup(None) is DocumentDedupDecision.CREATE


@pytest.mark.parametrize(
    "status",
    [
        DocumentStatus.UPLOADING,
        DocumentStatus.EXTRACTING,
        DocumentStatus.REVIEWING,
        DocumentStatus.COMPLETE,
    ],
)
def test_existing_non_failed_status_reuses(status: DocumentStatus) -> None:
    """命中任一中途/终态（只要不是 ``failed``）就复用已有行，不新建、不重复上传。"""
    assert decide_document_dedup(status) is DocumentDedupDecision.REUSE


def test_failed_existing_document_creates_new() -> None:
    """``failed`` 是一次坏掉的尝试，不该挡住同一份 PDF 的重新上传——建一份新的。"""
    assert decide_document_dedup(DocumentStatus.FAILED) is DocumentDedupDecision.CREATE
