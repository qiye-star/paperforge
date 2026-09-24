"""``manifest.py`` 的单测——纯函数，合成数据，不需要真实 PDF。"""

from __future__ import annotations

from jianti_domains.enums import ExtractionVariantSource
from jianti_domains.ingestion.manifest import build_manifest, find_manifest_item, manifest_id_for
from jianti_domains.ingestion.schema import ParseResult

from ._extraction_factories import parsed_question, parsed_section


def test_manifest_id_is_deterministic_from_section_ordinal_and_number() -> None:
    assert manifest_id_for(1, "5") == manifest_id_for(1, "5")
    assert manifest_id_for(1, "5") != manifest_id_for(2, "5")
    assert manifest_id_for(1, "5") != manifest_id_for(1, "6")


def test_build_manifest_produces_one_item_per_question_in_original_order() -> None:
    sections = (parsed_section(1, "英语部分"), parsed_section(2, "数学部分"))
    questions = (
        parsed_question(section_label="英语部分", number="1"),
        parsed_question(section_label="英语部分", number="2"),
        parsed_question(section_label="数学部分", number="1"),
    )
    parse_result = ParseResult(
        source=ExtractionVariantSource.TEXT, content_kind=None, sections=sections, questions=questions
    )

    manifest = build_manifest(parse_result)

    assert [item.number for item in manifest.items] == ["1", "2", "1"]
    assert [item.section_label for item in manifest.items] == ["英语部分", "英语部分", "数学部分"]


def test_build_manifest_ids_encode_section_ordinal_so_same_number_in_different_sections_differ() -> None:
    sections = (parsed_section(1, "英语部分"), parsed_section(2, "数学部分"))
    questions = (
        parsed_question(section_label="英语部分", number="1"),
        parsed_question(section_label="数学部分", number="1"),
    )
    parse_result = ParseResult(
        source=ExtractionVariantSource.TEXT, content_kind=None, sections=sections, questions=questions
    )

    manifest = build_manifest(parse_result)

    ids = [item.manifest_id for item in manifest.items]
    assert len(set(ids)) == 2, "题号在节内唯一，但跨节可以重复——manifest_id 必须区分开"


def test_build_manifest_page_numbers_come_from_source_pages() -> None:
    sections = (parsed_section(1, "正式题目"),)
    questions = (parsed_question(section_label="正式题目", number="1", page_number=3, source_pages=(3, 4)),)
    parse_result = ParseResult(
        source=ExtractionVariantSource.TEXT, content_kind=None, sections=sections, questions=questions
    )

    manifest = build_manifest(parse_result)

    assert manifest.items[0].page_numbers == (3, 4)


def test_build_manifest_falls_back_to_page_number_when_source_pages_empty() -> None:
    sections = (parsed_section(1, "正式题目"),)
    questions = (parsed_question(section_label="正式题目", number="1", page_number=5, source_pages=()),)
    parse_result = ParseResult(
        source=ExtractionVariantSource.TEXT, content_kind=None, sections=sections, questions=questions
    )

    manifest = build_manifest(parse_result)

    assert manifest.items[0].page_numbers == (5,)


def test_find_manifest_item_returns_none_for_unknown_id() -> None:
    parse_result = ParseResult(
        source=ExtractionVariantSource.TEXT,
        content_kind=None,
        sections=(parsed_section(1, "正式题目"),),
        questions=(parsed_question(section_label="正式题目", number="1"),),
    )
    manifest = build_manifest(parse_result)

    assert find_manifest_item(manifest, "s99-q99") is None
    real_id = manifest.items[0].manifest_id
    assert find_manifest_item(manifest, real_id) is manifest.items[0]
