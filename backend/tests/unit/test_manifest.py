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


def test_build_manifest_disambiguates_a_real_duplicate_number_within_the_same_section() -> None:
    """真实基准测试实测：2024答案.pdf 数学部分原卷自己印的题号顺序是 5、6、3、7——

    "3" 是原卷的编号错误，路径 A 如实转录。两道题都落在同一个 (数学部分, "3")，
    如果不消歧会共用同一个 manifest_id，视觉核实时无法区分，被
    `build_verification_report()` 判定成协议违约。
    """
    sections = (parsed_section(1, "数学部分"),)
    questions = (
        parsed_question(section_label="数学部分", number="6", stem="下面图形中……"),
        parsed_question(section_label="数学部分", number="3", stem="上建搭的积木……"),
        parsed_question(section_label="数学部分", number="7", stem="如图，两个相同的直角三角形……"),
    )
    parse_result = ParseResult(
        source=ExtractionVariantSource.TEXT, content_kind=None, sections=sections, questions=questions
    )

    manifest = build_manifest(parse_result)

    ids = [item.manifest_id for item in manifest.items]
    assert len(ids) == len(set(ids)), "同一份 manifest 内部的 id 必须唯一，即使原卷题号本身有重复"
    # 只有真正撞车的那道题被加了后缀，其余题目的 id 不受影响——不为了消歧一道题
    # 而牵连改动整份 manifest 里其他题目已经生成好的 id。
    assert ids[0] == manifest_id_for(1, "6")
    assert ids[1] == manifest_id_for(1, "3")
    assert ids[2] == manifest_id_for(1, "7")


def test_build_manifest_disambiguates_three_or_more_real_duplicates() -> None:
    sections = (parsed_section(1, "正式题目"),)
    questions = (
        parsed_question(section_label="正式题目", number="1"),
        parsed_question(section_label="正式题目", number="1"),
        parsed_question(section_label="正式题目", number="1"),
    )
    parse_result = ParseResult(
        source=ExtractionVariantSource.TEXT, content_kind=None, sections=sections, questions=questions
    )

    manifest = build_manifest(parse_result)

    ids = [item.manifest_id for item in manifest.items]
    assert len(set(ids)) == 3
    assert ids[0] == manifest_id_for(1, "1")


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
