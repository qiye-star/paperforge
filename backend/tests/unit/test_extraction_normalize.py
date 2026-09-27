"""``jianti_domains.ingestion.normalize`` 的单元测试。

期望值逐条核对 ``lib/document-extraction.ts:99-161``（``normalizeQuestionValue``/
``safeExtractionBox``）与 ``lib/question-text.js:5-8``（``stripLeadingQuestionNumber``），
以及本模块相对旧实现新增的三处行为（模块 docstring 已经详细列出）：``option_key`` 同题内去重、
``sectionLabel`` 找不到节时追加新节而不丢题、彻底没有 ``needsHumanReview`` 概念。

测试用的 ``raw``/``asset`` 字典都是 camelCase——与 ``jianti_domains.ingestion.prompts`` 里
``SYSTEM_PROMPT`` 示例事件、``stream_parser.QuestionRecord.question`` 的实际形状一致。
"""

from typing import Any

import pytest

from jianti_core.errors import ExtractionProtocolError
from jianti_domains.enums import AssetKind, AssetRole, QuestionType
from jianti_domains.ingestion.normalize import (
    normalize_question,
    normalize_sections,
    safe_extraction_box,
    strip_leading_question_number,
)
from jianti_domains.ingestion.schema import ParsedSection

# ── 测试用原始 JSON 构造器 ───────────────────────────────────────────────


def _raw(**overrides: Any) -> dict[str, Any]:
    """一道最小合法单选题的原始（camelCase）JSON，测试只覆盖自己关心的字段。"""
    base: dict[str, Any] = {
        "sectionLabel": "第一部分",
        "number": "1",
        "type": "single",
        "stem": "示例题干",
        "score": None,
        "options": [{"key": "A", "content": "选项A"}, {"key": "B", "content": "选项B"}],
        "answer": "A",
        "analysis": "示例解析",
        "firstLinePage": 1,
        "sourcePages": [1],
        "assets": [],
        "tags": [],
        "confidence": 1.0,
    }
    base.update(overrides)
    return base


def _asset(**overrides: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "role": "question",
        "kind": "figure",
        "label": "题图",
        "page": 1,
        "bbox": {"x": 10, "y": 10, "width": 20, "height": 15},
    }
    base.update(overrides)
    return base


def _sections() -> list[ParsedSection]:
    return [ParsedSection(ordinal=1, label="第一部分")]


# ── 题号必须合法，否则整题按协议违约处理（丢弃 by 调用方，见模块 docstring）──────


def test_invalid_number_raises_extraction_protocol_error() -> None:
    with pytest.raises(ExtractionProtocolError):
        normalize_question(_raw(number="01"), sections=_sections(), page_count=1, allowed_tags=[])


def test_missing_number_raises_extraction_protocol_error() -> None:
    with pytest.raises(ExtractionProtocolError):
        normalize_question(_raw(number=""), sections=_sections(), page_count=1, allowed_tags=[])


# ── stem 去掉开头的顶层题号（lib/question-text.js:5-8）────────────────────


@pytest.mark.parametrize(
    ("stem", "number", "expected"),
    [
        pytest.param("1. 已知集合", "1", "已知集合", id="ascii_dot"),
        pytest.param("1．已知集合", "1", "已知集合", id="fullwidth_dot"),
        pytest.param("1、已知集合", "1", "已知集合", id="dunhao"),
        pytest.param("1。已知集合", "1", "已知集合", id="fullwidth_period"),
        pytest.param("  1.  已知集合", "1", "已知集合", id="leading_and_inner_whitespace"),
        pytest.param("1.5 千克", "1", "1.5 千克", id="decimal_point_not_stripped"),
        pytest.param("1:2 的比例", "1", "1:2 的比例", id="colon_not_a_delimiter"),
        pytest.param("11. 已知", "1", "11. 已知", id="number_must_match_exactly_not_prefix"),
    ],
)
def test_strip_leading_question_number(stem: str, number: str, expected: str) -> None:
    assert strip_leading_question_number(stem, number) == expected


def test_stem_stripping_is_applied_inside_normalize_question() -> None:
    question, _ = normalize_question(
        _raw(number="1", stem="1. 已知集合 {1,2}"), sections=_sections(), page_count=1, allowed_tags=[]
    )
    assert question.stem == "已知集合 {1,2}"


def test_stem_with_decimal_survives_normalize_question() -> None:
    question, _ = normalize_question(
        _raw(number="1", stem="1.5 千克"), sections=_sections(), page_count=1, allowed_tags=[]
    )
    assert question.stem == "1.5 千克"


# ── bbox 夹逼；数组形 bbox 直接丢弃该 asset ────────────────────────────────


def test_safe_extraction_box_clamps_out_of_range_values() -> None:
    x, y, width, height = safe_extraction_box({"x": -5, "y": 150, "width": 500, "height": -3})
    assert x == 0.0
    assert y == 99.9
    assert width == pytest.approx(100.0)
    assert height == pytest.approx(0.1)


def test_safe_extraction_box_defaults_missing_fields() -> None:
    assert safe_extraction_box({}) == (0.0, 0.0, 10.0, 10.0)


def test_array_form_bbox_discards_the_asset() -> None:
    raw = _raw(assets=[_asset(bbox=[9, 39, 35, 55])])
    question, diagnostics = normalize_question(raw, sections=_sections(), page_count=1, allowed_tags=[])
    assert question.images == ()
    assert diagnostics["discardedAssets"] == []


# ── asset.page 必须是 1..page_count 的整数，否则丢弃该 asset ───────────────


def test_asset_with_out_of_range_page_is_discarded() -> None:
    raw = _raw(assets=[_asset(page=5)])
    question, _ = normalize_question(raw, sections=_sections(), page_count=2, allowed_tags=[])
    assert question.images == ()


def test_asset_with_valid_page_is_kept() -> None:
    raw = _raw(assets=[_asset(page=2)])
    question, _ = normalize_question(raw, sections=_sections(), page_count=2, allowed_tags=[])
    assert len(question.images) == 1
    assert question.images[0].page_number == 2


# ── page_number 解析优先级 ──────────────────────────────────────────────


def test_page_number_prefers_first_line_page_when_within_source_pages() -> None:
    raw = _raw(firstLinePage=2, sourcePages=[1, 2, 3])
    question, _ = normalize_question(raw, sections=_sections(), page_count=3, allowed_tags=[])
    assert question.page_number == 2


def test_page_number_falls_back_to_first_source_page() -> None:
    raw = _raw(firstLinePage=5, sourcePages=[1, 2])
    question, _ = normalize_question(raw, sections=_sections(), page_count=5, allowed_tags=[])
    assert question.page_number == 1


def test_page_number_falls_back_to_first_question_role_asset_page() -> None:
    raw = _raw(
        firstLinePage=None,
        sourcePages=[],
        assets=[
            _asset(role="answer", page=4, label="答案图"),
            _asset(role="question", page=3, label="题图"),
        ],
    )
    question, _ = normalize_question(raw, sections=_sections(), page_count=4, allowed_tags=[])
    assert question.page_number == 3


def test_page_number_defaults_to_one_when_nothing_resolves() -> None:
    raw = _raw(firstLinePage=None, sourcePages=[], assets=[])
    question, _ = normalize_question(raw, sections=_sections(), page_count=4, allowed_tags=[])
    assert question.page_number == 1


# ── type/kind/role 白名单 + 默认值 ─────────────────────────────────────


def test_type_defaults_to_answer_when_not_in_whitelist() -> None:
    question, _ = normalize_question(_raw(type="essay"), sections=_sections(), page_count=1, allowed_tags=[])
    assert question.type is QuestionType.ANSWER


@pytest.mark.parametrize("value", ["single", "multiple", "fill", "answer"])
def test_type_whitelist_values_are_preserved(value: str) -> None:
    question, _ = normalize_question(_raw(type=value), sections=_sections(), page_count=1, allowed_tags=[])
    assert question.type.value == value


def test_asset_kind_defaults_to_figure_when_not_in_whitelist() -> None:
    raw = _raw(assets=[_asset(kind="chart")])
    question, _ = normalize_question(raw, sections=_sections(), page_count=1, allowed_tags=[])
    assert question.images[0].kind is AssetKind.FIGURE


def test_asset_role_defaults_to_question_when_not_in_whitelist() -> None:
    raw = _raw(assets=[_asset(role="illustration")])
    question, _ = normalize_question(raw, sections=_sections(), page_count=1, allowed_tags=[])
    assert question.images[0].role_hint is AssetRole.QUESTION


def test_asset_role_option_is_preserved_with_option_key() -> None:
    raw = _raw(assets=[_asset(role="option", optionKey="A")])
    question, _ = normalize_question(raw, sections=_sections(), page_count=1, allowed_tags=[])
    assert question.images[0].role_hint is AssetRole.OPTION
    assert question.images[0].option_key == "A"


# ── tags 去重 + 白名单过滤 + 截断 3 ─────────────────────────────────────


def test_tags_are_deduplicated_filtered_and_truncated_to_three() -> None:
    raw = _raw(tags=["A", "x", "A", "B", "C", "D"])
    allowed = {"A", "B", "C", "D"}
    question, _ = normalize_question(raw, sections=_sections(), page_count=1, allowed_tags=allowed)
    assert question.tags == ("A", "B", "C")


def test_tags_default_to_empty_when_missing() -> None:
    question, _ = normalize_question(_raw(tags=None), sections=_sections(), page_count=1, allowed_tags=["A"])
    assert question.tags == ()


# ── confidence 夹到 [0,1]，默认 0 ────────────────────────────────────────


@pytest.mark.parametrize(
    ("raw_confidence", "expected"),
    [
        pytest.param(-1, 0.0, id="below_zero_clamped"),
        pytest.param(0.42, 0.42, id="within_range_preserved"),
        pytest.param(2, 1.0, id="above_one_clamped"),
        pytest.param(None, 0.0, id="missing_defaults_to_zero"),
    ],
)
def test_confidence_is_clamped(raw_confidence: float | None, expected: float) -> None:
    question, _ = normalize_question(
        _raw(confidence=raw_confidence), sections=_sections(), page_count=1, allowed_tags=[]
    )
    assert question.confidence == pytest.approx(expected)


# ── option_key 同题内去重（保留第一个），丢弃的进 discardedAssets 诊断 ──────


def test_duplicate_option_key_keeps_first_and_records_diagnostics() -> None:
    raw = _raw(
        assets=[
            _asset(role="option", optionKey="A", label="A配图-1"),
            _asset(role="option", optionKey="A", label="A配图-2"),
        ]
    )
    question, diagnostics = normalize_question(raw, sections=_sections(), page_count=1, allowed_tags=[])
    assert len(question.images) == 1
    assert question.images[0].label == "A配图-1"
    expected_diagnostic = {"optionKey": "A", "role": "option", "kind": "figure", "page": 1}
    assert diagnostics["discardedAssets"] == [expected_diagnostic]


def test_distinct_option_keys_are_all_kept() -> None:
    raw = _raw(
        assets=[
            _asset(role="option", optionKey="A"),
            _asset(role="option", optionKey="B"),
        ]
    )
    question, diagnostics = normalize_question(raw, sections=_sections(), page_count=1, allowed_tags=[])
    assert len(question.images) == 2
    assert diagnostics["discardedAssets"] == []


def test_assets_without_option_key_are_never_deduplicated_against_each_other() -> None:
    raw = _raw(assets=[_asset(role="question"), _asset(role="question")])
    question, diagnostics = normalize_question(raw, sections=_sections(), page_count=1, allowed_tags=[])
    assert len(question.images) == 2
    assert diagnostics["discardedAssets"] == []


# ── sectionLabel 未出现在已知 sections 里时追加新节，而不是丢题 ────────────


def test_unknown_section_label_appends_new_section_instead_of_dropping_question() -> None:
    sections = [ParsedSection(ordinal=1, label="第一部分")]
    question, _ = normalize_question(
        _raw(sectionLabel="附加题"), sections=sections, page_count=1, allowed_tags=[]
    )
    assert question.section_label == "附加题"
    assert [s.label for s in sections] == ["第一部分", "附加题"]
    assert sections[-1].ordinal == 2
    assert sections[-1].is_question_section is True


def test_known_section_label_does_not_create_a_duplicate_section() -> None:
    sections = [ParsedSection(ordinal=1, label="第一部分")]
    normalize_question(_raw(sectionLabel="第一部分"), sections=sections, page_count=1, allowed_tags=[])
    assert len(sections) == 1


def test_new_section_ordinal_continues_from_the_current_maximum() -> None:
    sections = [ParsedSection(ordinal=3, label="第一部分"), ParsedSection(ordinal=7, label="第二部分")]
    normalize_question(_raw(sectionLabel="附加题"), sections=sections, page_count=1, allowed_tags=[])
    assert sections[-1].ordinal == 8


# ── normalize_sections：meta 事件 sections 数组 → tuple[ParsedSection, ...] ─


def test_normalize_sections_builds_parsed_sections_from_raw_array() -> None:
    raw = [
        {"ordinal": 1, "label": "第一部分 选择题", "isQuestionSection": True},
        {"ordinal": 2, "label": "考生须知", "isQuestionSection": False, "subject": None},
    ]
    sections = normalize_sections(raw)
    assert sections == (
        ParsedSection(ordinal=1, label="第一部分 选择题", is_question_section=True),
        ParsedSection(ordinal=2, label="考生须知", is_question_section=False),
    )


def test_normalize_sections_defaults_is_question_section_to_true() -> None:
    sections = normalize_sections([{"ordinal": 1, "label": "第一部分"}])
    assert sections[0].is_question_section is True


@pytest.mark.parametrize(
    "raw",
    [
        pytest.param("not a list", id="not_a_list"),
        pytest.param([{"label": "缺 ordinal"}], id="missing_ordinal"),
        pytest.param([{"ordinal": 1}], id="missing_label"),
        pytest.param([{"ordinal": 1, "label": ""}], id="empty_label"),
        pytest.param(["not a dict"], id="element_not_a_dict"),
    ],
)
def test_normalize_sections_rejects_malformed_input(raw: object) -> None:
    with pytest.raises(ExtractionProtocolError):
        normalize_sections(raw)


# ── 10d §五（D5）：视觉的粗略纵向范围 → auto_vision 估算框 ─────────────


def test_region_hints_become_question_spans_with_page_width_boxes() -> None:
    hints = [
        {"page": 2, "yStart": 60, "yEnd": 95},
        {"page": 1, "yStart": 12.5, "yEnd": 35},
        {"page": 1, "yStart": 40, "yEnd": 50},  # 同页第二条：丢弃
    ]
    question, _ = normalize_question(
        _raw(regionHints=hints, sourcePages=[1, 2]), sections=_sections(), page_count=2, allowed_tags=[]
    )
    assert [(span.page_number, span.part.value, dict(span.bbox)) for span in question.spans] == [
        (1, "question", {"x": 4.0, "y": 12.5, "width": 92.0, "height": 22.5}),
        (2, "question", {"x": 4.0, "y": 60.0, "width": 92.0, "height": 35.0}),
    ]


@pytest.mark.parametrize(
    "hint",
    [
        {"page": 3, "yStart": 10, "yEnd": 20},  # 页码越界
        {"page": 1, "yStart": 30, "yEnd": 20},  # 倒过来
        {"page": 1, "yStart": -5, "yEnd": 20},  # 越出 0~100
        {"page": 1, "yStart": 10, "yEnd": 10.5},  # 高度不足 1%
        {"page": True, "yStart": 10, "yEnd": 20},
        {"page": 1, "yStart": "10", "yEnd": 20},
        "不是对象",
    ],
)
def test_bad_region_hints_are_dropped_not_errors(hint: object) -> None:
    question, _ = normalize_question(
        _raw(regionHints=[hint]), sections=_sections(), page_count=2, allowed_tags=[]
    )
    assert question.spans == ()


def test_missing_region_hints_mean_no_spans() -> None:
    question, _ = normalize_question(_raw(), sections=_sections(), page_count=1, allowed_tags=[])
    assert question.spans == ()
