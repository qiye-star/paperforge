"""``jianti_domains.bank.diagrams``：受限题图 DSL 的解析与 SVG 渲染（docs/rebuild/11，风险项之一）。

黄金值（``svgs`` 段）由 tag `legacy-nextjs-final` 里的
tests/unit/golden/make_variation_golden.mjs（脚本已随旧系统删除，JSON 为冻结夹具） 跑旧 JS 实现
（lib/question-diagrams.ts:parseQuestionDiagram/renderQuestionDiagramSvg）产出，逐字节比对，不手算不手改。
其余测试覆盖旧 tests/question-diagrams.test.mjs 未覆盖到的边界（数量上限、字段白名单、坐标范围等）。
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

import pytest

from jianti_domains.bank.diagrams import DiagramError, parse_question_diagram, render_question_diagram_svg

GOLDEN = json.loads((Path(__file__).parent / "golden" / "variation_golden.json").read_text(encoding="utf-8"))


def test_golden_svgs_not_empty() -> None:  # 防止黄金脚本回归成静默跑空
    assert len(GOLDEN["svgs"]) >= 4


@pytest.mark.parametrize("case", GOLDEN["svgs"], ids=lambda c: c["id"])
def test_render_matches_legacy_js_byte_for_byte(case: dict[str, Any]) -> None:
    diagram = parse_question_diagram(case["diagram"])
    assert diagram is not None
    assert render_question_diagram_svg(diagram) == case["svg"]


def _diagram(elements: list[dict[str, object]], **overrides: object) -> dict[str, object]:
    base: dict[str, object] = {"version": 1, "kind": "geometry", "altText": "示意图", "elements": elements}
    base.update(overrides)
    return base


def test_none_value_returns_none() -> None:  # JS `parseQuestionDiagram(undefined/null)` 返回 null
    assert parse_question_diagram(None) is None


def test_extra_field_rejected() -> None:
    diagram = _diagram([{"type": "text", "at": [100, 100], "text": "ok", "href": "javascript:alert(1)"}])
    with pytest.raises(DiagramError, match="不支持的字段"):
        parse_question_diagram(diagram)


@pytest.mark.parametrize("x", [-1, 1000.1])
def test_coordinate_out_of_range_rejected(x: float) -> None:
    diagram = _diagram([{"type": "point", "at": [x, 20], "label": "A"}])
    with pytest.raises(DiagramError, match="0–1000"):
        parse_question_diagram(diagram)


def test_zero_elements_rejected() -> None:
    with pytest.raises(DiagramError, match="1–48"):
        parse_question_diagram(_diagram([]))


def test_49_elements_rejected() -> None:
    elements: list[dict[str, object]] = [{"type": "point", "at": [10, 10], "label": ""} for _ in range(49)]
    with pytest.raises(DiagramError, match="1–48"):
        parse_question_diagram(_diagram(elements))


def test_polygon_with_two_points_rejected() -> None:
    diagram = _diagram([{"type": "polygon", "points": [[10, 10], [20, 20]], "label": ""}])
    with pytest.raises(DiagramError, match="3–96"):
        parse_question_diagram(diagram)


def test_polyline_with_97_points_rejected() -> None:
    points = [[i % 1000, i % 1000] for i in range(97)]
    element = {"type": "polyline", "points": points, "label": "", "dashed": False, "arrowEnd": False}
    with pytest.raises(DiagramError, match="2–96"):
        parse_question_diagram(_diagram([element]))


def test_invalid_version_rejected() -> None:
    diagram = _diagram([{"type": "point", "at": [10, 10], "label": ""}], version=2)
    with pytest.raises(DiagramError, match="题图版本无效"):
        parse_question_diagram(diagram)


def test_version_true_rejected() -> None:  # Python bool 是 int 子类，True == 1 但 JS `!== 1` 拒绝它
    diagram = _diagram([{"type": "point", "at": [10, 10], "label": ""}], version=True)
    with pytest.raises(DiagramError, match="题图版本无效"):
        parse_question_diagram(diagram)


def test_invalid_kind_rejected() -> None:
    diagram = _diagram([{"type": "point", "at": [10, 10], "label": ""}], kind="map")
    with pytest.raises(DiagramError, match="题图类型无效"):
        parse_question_diagram(diagram)


def test_unknown_element_type_rejected() -> None:
    diagram = _diagram([{"type": "arrow3d", "at": [10, 10]}])
    with pytest.raises(DiagramError, match="类型不受支持"):
        parse_question_diagram(diagram)


def test_alt_text_empty_rejected() -> None:
    diagram = _diagram([{"type": "point", "at": [10, 10], "label": ""}], altText="")
    with pytest.raises(DiagramError):
        parse_question_diagram(diagram)


def test_alt_text_181_chars_rejected() -> None:
    diagram = _diagram([{"type": "point", "at": [10, 10], "label": ""}], altText="a" * 181)
    with pytest.raises(DiagramError):
        parse_question_diagram(diagram)


def test_label_41_chars_rejected() -> None:
    diagram = _diagram([{"type": "point", "at": [10, 10], "label": "a" * 41}])
    with pytest.raises(DiagramError):
        parse_question_diagram(diagram)


# label 上限 40：长度按 JS `String.length`（UTF-16 码元）算，不是 Python `len()`（码点）——
# "😀" 是 astral 平面字符，JS 里按代理对算 2 个码元，Python `len("😀")` 却是 1。
def test_label_21_emoji_rejected_42_utf16_units() -> None:
    diagram = _diagram([{"type": "point", "at": [10, 10], "label": "\U0001f600" * 21}])
    with pytest.raises(DiagramError):
        parse_question_diagram(diagram)


def test_label_20_emoji_accepted_40_utf16_units() -> None:
    diagram = _diagram([{"type": "point", "at": [10, 10], "label": "\U0001f600" * 20}])
    parsed = parse_question_diagram(diagram)
    assert parsed is not None
    assert parsed["elements"][0]["label"] == "\U0001f600" * 20


# altText 上限 180：同一个 UTF-16 码元计数问题，换一个字段（altText 而不是 label）覆盖。
def test_alt_text_91_emoji_rejected_182_utf16_units() -> None:
    diagram = _diagram([{"type": "point", "at": [10, 10], "label": ""}], altText="\U0001f600" * 91)
    with pytest.raises(DiagramError):
        parse_question_diagram(diagram)


def test_alt_text_90_emoji_accepted_180_utf16_units() -> None:
    diagram = _diagram([{"type": "point", "at": [10, 10], "label": ""}], altText="\U0001f600" * 90)
    parsed = parse_question_diagram(diagram)
    assert parsed is not None
    assert parsed["altText"] == "\U0001f600" * 90


def test_text_with_control_char_rejected() -> None:
    diagram = _diagram([{"type": "text", "at": [10, 10], "text": "a\u0007b"}])
    with pytest.raises(DiagramError):
        parse_question_diagram(diagram)


def test_axes_missing_label_falls_back_to_x_y() -> None:
    diagram = _diagram(
        [{"type": "axes", "origin": [400, 400], "xLabel": "", "yLabel": "", "grid": False}],
        kind="coordinate",
    )
    parsed = parse_question_diagram(diagram)
    assert parsed is not None
    element = parsed["elements"][0]
    assert element["xLabel"] == "x"
    assert element["yLabel"] == "y"


def test_output_excludes_script_and_javascript_scheme() -> None:
    diagram = _diagram(
        [{"type": "text", "at": [100, 100], "text": "</script><script>alert(1)</script>"}],
        altText="javascript:alert(1)",
    )
    parsed = parse_question_diagram(diagram)
    assert parsed is not None
    svg = render_question_diagram_svg(parsed)
    assert not re.search(r"<script", svg, re.IGNORECASE)
    assert not re.search(r'\b(?:href|src)=["\'](?:javascript:|https?:)', svg, re.IGNORECASE)


def test_label_angle_brackets_are_escaped() -> None:
    diagram = _diagram([{"type": "point", "at": [100, 100], "label": "<b>"}])
    parsed = parse_question_diagram(diagram)
    assert parsed is not None
    svg = render_question_diagram_svg(parsed)
    assert "&lt;b&gt;" in svg
    assert "<b>" not in svg
