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
    ContentMatch,
    DocumentDedupDecision,
    decide_document_dedup,
    document_name_key,
    match_document_content,
    page_fingerprint,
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


# ── 10f：同名键与逐页指纹（docs/rebuild/10f §2.1、§3.1）──────────────────────


@pytest.mark.parametrize(
    ("name", "key"),
    [
        ("2021答案.pdf", "2021答案"),
        ("2021答案.PDF", "2021答案"),
        ("２０２１答案.pdf", "2021答案"),
        (" 2021答案 .pdf", "2021答案"),
        ("Math  Final.Pdf", "math final"),
        ("2021答案 (1).pdf", "2021答案 (1)"),
        ("2021答案-副本.pdf", "2021答案-副本"),
        ("答案.pdf.pdf", "答案.pdf"),
    ],
)
def test_document_name_key(name: str, key: str) -> None:
    assert document_name_key(name) == key


def test_page_fingerprint_ignores_spacing_and_punctuation_and_skips_short_pages() -> None:
    page = "1．下列说法正确的是（  ）A．地球是圆的 B．太阳绕地球转"
    assert page_fingerprint(page) == page_fingerprint(page.replace("（  ）", "()").replace(" ", ""))
    assert page_fingerprint(page) != page_fingerprint(page.replace("地球", "月球"))
    assert page_fingerprint("第 3 页") is None  # 不足 20 字：封面、纯图页
    assert page_fingerprint("") is None


def _pages(*marks: str | None) -> list[str | None]:
    text = "这是第{}页的题目文字，足够长才能参与整卷比较"
    return [None if m is None else page_fingerprint(text.format(m)) for m in marks]


def test_copies_match_and_different_papers_do_not() -> None:
    assert match_document_content(_pages("1", "2", "3"), _pages("1", "2", "3")) == ContentMatch(3, 3)
    assert match_document_content(_pages("1", "2", "3"), _pages("4", "5", "6")) is None


def test_page_count_must_match() -> None:
    assert match_document_content(_pages("1", "2", "3"), _pages("1", "2", "3", "4")) is None


def test_needs_three_comparable_pages() -> None:
    assert match_document_content(_pages("1", "2", None), _pages("1", "2", None)) is None
    assert match_document_content(_pages(None, None, None), _pages(None, None, None)) is None


def test_ninety_percent_boundary() -> None:
    ten = [str(n) for n in range(10)]
    nine_same = [*ten[:9], "x"]
    eight_same = [*ten[:8], "x", "y"]
    assert match_document_content(_pages(*ten), _pages(*nine_same)) == ContentMatch(9, 10)
    assert match_document_content(_pages(*ten), _pages(*eight_same)) is None
