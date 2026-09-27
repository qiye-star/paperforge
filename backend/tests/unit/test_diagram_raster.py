"""``jianti_adapters.bank.diagram_raster``：SVG -> PNG 栅格化（D2，resvg-py 取代旧实现的 sharp）。

见 backend/CLAUDE.md 与 docs/rebuild/11 §一 第 8 条：已在本机验证 resvg-py 0.5.0 能正确渲染中文/箭头/虚线。
本测试只验证适配层的契约（PNG 魔数、像素尺寸、中文不炸），不重复 diagrams.py 的 DSL 断言。
"""

from __future__ import annotations

import io

from PIL import Image

from jianti_adapters.bank.diagram_raster import PNG_MAGIC, render_diagram_png
from jianti_domains.bank.diagrams import parse_question_diagram, render_question_diagram_svg

_SIMPLE_SVG = (
    '<svg xmlns="http://www.w3.org/2000/svg" width="720" height="480" viewBox="0 0 720 480">'
    '<rect width="100%" height="100%" fill="white"/>'
    '<circle cx="360" cy="240" r="40" fill="#17211d"/>'
    "</svg>"
)


def test_render_diagram_png_starts_with_png_magic() -> None:
    data = render_diagram_png(_SIMPLE_SVG)
    assert data.startswith(PNG_MAGIC)


def test_render_diagram_png_has_expected_pixel_dimensions() -> None:
    data = render_diagram_png(_SIMPLE_SVG)
    image = Image.open(io.BytesIO(data))
    assert image.format == "PNG"
    assert (image.width, image.height) == (720, 480)


def test_render_diagram_png_with_chinese_label_does_not_raise() -> None:
    diagram = parse_question_diagram(
        {
            "version": 1,
            "kind": "geometry",
            "altText": "中文标注示意图",
            "elements": [{"type": "point", "at": [400, 300], "label": "中文标注"}],
        }
    )
    assert diagram is not None
    svg = render_question_diagram_svg(diagram)
    data = render_diagram_png(svg)
    assert data.startswith(PNG_MAGIC)
    image = Image.open(io.BytesIO(data))
    assert (image.width, image.height) == (720, 480)
