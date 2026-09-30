"""阶段 14 D1：平台公共题库合成文档的命名与题号去重（纯逻辑）。"""

from jianti_domains.bank.public_bank import (
    MAX_ADOPT_BATCH,
    PUBLIC_BANK_DOCUMENT_MIME,
    deduplicated_number,
    public_document_name,
)


def test_public_document_name_skips_missing_parts_and_never_mentions_the_source() -> None:
    assert public_document_name("数学", "初二", 2024) == "公共题库 · 数学 · 初二 · 2024"
    assert public_document_name(None, " ", None) == "公共题库"
    assert public_document_name("英语", None, None) == "公共题库 · 英语"


def test_deduplicated_number_appends_suffix_until_free() -> None:
    assert deduplicated_number("3", set()) == "3"
    assert deduplicated_number("3", {"3"}) == "3（2）"
    assert deduplicated_number("3", {"3", "3（2）"}) == "3（3）"


def test_constants() -> None:
    assert PUBLIC_BANK_DOCUMENT_MIME == "application/x-jianti-public"
    assert MAX_ADOPT_BATCH == 50
