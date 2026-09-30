"""受限题图 DSL：解析 + SVG 渲染（docs/rebuild/11 §一 第 8 条，风险项之一）。

逐函数照搬 ``lib/question-diagrams.ts``，与旧 JS 输出逐字节一致——黄金测试见
``tests/unit/test_diagrams.py`` + ``tests/unit/golden/variation_golden.json``（由
``tag `legacy-nextjs-final` 里的
tests/unit/golden/make_variation_golden.mjs
（脚本已随旧系统删除，JSON 为冻结夹具）`` 跑旧 JS 实现产出，不许手算/手改）。

与旧实现的字面差异只有一处，刻意为之并记在这里：``_coordinate``/半径解析只接受 int/float
（排除 ``bool``，Python 里 ``bool`` 是 ``int`` 子类）与可解析的非空数字字符串，**拒绝**
``None``/``""``/``True``/``False``——JS ``Number(value)`` 会把这几种静默转换成 ``0``/``1``，
这里选择更严格地报错而不是复刻这个容易踩坑的隐式转换。

三个必须对齐 JS 语义的数字细节（不能用 Python 默认行为）：

1. ``Math.round(x * 1000) / 1000`` —— Python 内置 ``round()`` 是银行家舍入，不能用；
   本 DSL 的坐标恒 ``>= 0``，``floor(x + 0.5)`` 与 ``Math.round`` 在非负数上等价。
2. JS 模板字符串里数字转文本：整数值不带 ``.0``；``-0`` 写成 ``0``；其余数字用最短往返
   十进制表示——Python ``repr(float)`` 与 JS ``Number.prototype.toString()`` 都用最短往返
   算法，在本 DSL 的取值范围内（不会进指数记法区间）逐字节一致。
3. 坐标换算的运算顺序照抄：``x / 1000 * 720``、``y / 1000 * 480``，先除后乘，不能合并成
   一步乘法——浮点运算不满足结合律，顺序错了黄金测试会在末位小数上崩。
"""

from __future__ import annotations

import math
import re
from collections.abc import Mapping
from typing import Any

from jianti_domains.bank.text_rules import js_length

_CANVAS_WIDTH = 720
_CANVAS_HEIGHT = 480
_MAX_ELEMENTS = 48
_MAX_POINTS_PER_ELEMENT = 96

# JS: /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/ —— 控制字符（保留 \t \n \r，它们在此之外）。
_CONTROL_CHARS = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")

_XML_ESCAPES = {"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;"}
_XML_ESCAPE_RE = re.compile(r"[&<>\"']")


class DiagramError(ValueError):
    """题图 DSL 解析失败：字段结构无效、超出数量/长度上限、坐标越界、未知图元类型等。"""


def _js_round3(value: float) -> float:
    """JS ``Math.round(x * 1000) / 1000``。Python ``round()`` 是银行家舍入，不能用；坐标恒 ``>= 0``，
    ``floor(x + 0.5)`` 与 ``Math.round`` 等价。
    """
    return math.floor(value * 1000 + 0.5) / 1000


def _js_num(value: float | int) -> str:
    """JS 模板字符串里的数字：整数值不带 ``.0``；``-0`` 写成 ``0``；其余用最短往返表示
    （Python ``repr`` 与 JS 一致；本 DSL 的取值范围不会进指数区间）。
    """
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return repr(value) if isinstance(value, float) else str(value)


def _to_finite_float(value: object) -> float | None:
    """JS ``Number(value)`` 的窄化版本，供坐标与半径共用。

    只接受 ``int``/``float``（排除 ``bool``）与可解析的非空数字字符串；解析失败、非有限数、
    或类型不在此列（含 ``None``/``""``/``True``/``False``，JS 里会被强转成 ``0``/``1``，这里
    故意更严格地拒绝）一律返回 ``None``，由调用方决定错误文案。
    """
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        number = float(value)
    elif isinstance(value, str) and value.strip():
        try:
            number = float(value)
        except ValueError:
            return None
    else:
        return None
    return number if math.isfinite(number) else None


def _record(value: object, label: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise DiagramError(f"{label}结构无效")
    return value


def _exact_keys(value: Mapping[str, Any], allowed: list[str], label: str) -> None:
    extras = [key for key in value if key not in allowed]
    if extras:
        raise DiagramError(f"{label}包含不支持的字段：{'、'.join(extras[:3])}")


def _text(value: object, limit: int, required: bool = False) -> str:
    # 长度按 JS ``String.length``（UTF-16 码元数）算，不能用 Python ``len()``（码点数）——
    # astral 平面字符（如 emoji）在 JS 里按代理对算 2，Python 默认按 1，`js_length` 复刻前者。
    result = value.strip() if isinstance(value, str) else ""
    if (required and not result) or js_length(result) > limit or _CONTROL_CHARS.search(result):
        raise DiagramError("题图文字为空、包含控制字符或长度超限")
    return result


def _bool(value: object) -> bool:
    return value is True


def _coordinate(value: object, label: str) -> float:
    number = _to_finite_float(value)
    if number is None or number < 0 or number > 1000:
        raise DiagramError(f"{label}必须在 0–1000 之间")
    return _js_round3(number)


def _point(value: object, label: str) -> list[float]:
    if not isinstance(value, list) or len(value) != 2:
        raise DiagramError(f"{label}必须是 [x,y]")
    return [_coordinate(value[0], f"{label}.x"), _coordinate(value[1], f"{label}.y")]


def _points(value: object, label: str, minimum: int = 2) -> list[list[float]]:
    if not isinstance(value, list) or len(value) < minimum or len(value) > _MAX_POINTS_PER_ELEMENT:
        raise DiagramError(f"{label}点数必须在 {minimum}–{_MAX_POINTS_PER_ELEMENT} 之间")
    return [_point(item, f"{label}[{index}]") for index, item in enumerate(value)]


def parse_question_diagram(value: object) -> dict[str, Any] | None:
    """校验并归一化题图 DSL；``None``/``undefined`` 透传为 ``None``（题目本来就没有题图）。

    失败时抛 ``DiagramError``（不是返回 ``None``——空题图与非法题图是两回事）。
    """
    if value is None:
        return None
    root = _record(value, "题图")
    _exact_keys(root, ["version", "kind", "altText", "elements"], "题图")
    version = root.get("version")
    # JS `root.version !== 1` 是严格相等：`true !== 1`。Python `bool` 是 `int` 子类，
    # `True != 1` 为 False，裸 `!=` 比较会让 "version": true 悄悄通过校验——用 `type(...) is not
    # int` 排除掉这个别名（与 `_bool()`/`_to_finite_float()` 已有的 bool 排除保持一致）。
    if type(version) is not int or version != 1:
        raise DiagramError("题图版本无效")
    kind = str(root.get("kind"))
    if kind not in ("geometry", "coordinate", "chart"):
        raise DiagramError("题图类型无效")
    elements_raw = root.get("elements")
    if not isinstance(elements_raw, list) or not (1 <= len(elements_raw) <= _MAX_ELEMENTS):
        raise DiagramError(f"题图图元数量必须在 1–{_MAX_ELEMENTS} 之间")

    elements: list[dict[str, Any]] = []
    for index, raw in enumerate(elements_raw):
        item = _record(raw, f"题图图元 {index + 1}")
        element_type = str(item.get("type"))
        label = f"题图图元 {index + 1}"
        if element_type == "line":
            _exact_keys(item, ["type", "from", "to", "label", "dashed", "arrowEnd"], label)
            elements.append(
                {
                    "type": element_type,
                    "from": _point(item.get("from"), f"{label}.from"),
                    "to": _point(item.get("to"), f"{label}.to"),
                    "label": _text(item.get("label"), 40),
                    "dashed": _bool(item.get("dashed")),
                    "arrowEnd": _bool(item.get("arrowEnd")),
                }
            )
        elif element_type == "point":
            _exact_keys(item, ["type", "at", "label"], label)
            elements.append(
                {
                    "type": element_type,
                    "at": _point(item.get("at"), f"{label}.at"),
                    "label": _text(item.get("label"), 40),
                }
            )
        elif element_type == "circle":
            _exact_keys(item, ["type", "center", "radius", "label"], label)
            radius = _to_finite_float(item.get("radius"))
            if radius is None or radius <= 0 or radius > 1000:
                raise DiagramError(f"{label}.radius 无效")
            elements.append(
                {
                    "type": element_type,
                    "center": _point(item.get("center"), f"{label}.center"),
                    "radius": _js_round3(radius),
                    "label": _text(item.get("label"), 40),
                }
            )
        elif element_type == "polygon":
            _exact_keys(item, ["type", "points", "label"], label)
            elements.append(
                {
                    "type": element_type,
                    "points": _points(item.get("points"), f"{label}.points", 3),
                    "label": _text(item.get("label"), 40),
                }
            )
        elif element_type == "polyline":
            _exact_keys(item, ["type", "points", "label", "dashed", "arrowEnd"], label)
            elements.append(
                {
                    "type": element_type,
                    "points": _points(item.get("points"), f"{label}.points"),
                    "label": _text(item.get("label"), 40),
                    "dashed": _bool(item.get("dashed")),
                    "arrowEnd": _bool(item.get("arrowEnd")),
                }
            )
        elif element_type == "axes":
            _exact_keys(item, ["type", "origin", "xLabel", "yLabel", "grid"], label)
            elements.append(
                {
                    "type": element_type,
                    "origin": _point(item.get("origin"), f"{label}.origin"),
                    "xLabel": _text(item.get("xLabel"), 20) or "x",
                    "yLabel": _text(item.get("yLabel"), 20) or "y",
                    "grid": _bool(item.get("grid")),
                }
            )
        elif element_type == "text":
            _exact_keys(item, ["type", "at", "text"], label)
            elements.append(
                {
                    "type": element_type,
                    "at": _point(item.get("at"), f"{label}.at"),
                    "text": _text(item.get("text"), 80, True),
                }
            )
        else:
            raise DiagramError(f"{label}类型不受支持")

    return {
        "version": 1,
        "kind": kind,
        "altText": _text(root.get("altText"), 180, True),
        "elements": elements,
    }


def _xml(value: str) -> str:
    return _XML_ESCAPE_RE.sub(lambda match: _XML_ESCAPES[match.group(0)], value)


def _scaled(point: list[float]) -> tuple[float, float]:
    x, y = point
    return x / 1000 * _CANVAS_WIDTH, y / 1000 * _CANVAS_HEIGHT


def _label_svg(label: str, at: list[float] | tuple[float, float]) -> str:
    if not label:
        return ""
    x, y = _scaled(list(at))
    return (
        f'<text x="{_js_num(x + 7)}" y="{_js_num(y - 7)}" font-size="18" '
        f"font-family=\"Arial, 'Noto Sans CJK SC', sans-serif\" fill=\"#17211d\">{_xml(label)}</text>"
    )


def render_question_diagram_svg(input: Mapping[str, Any]) -> str:
    """把 ``parse_question_diagram`` 的产物渲染成 SVG 字符串；开头像旧 JS 一样再解析一遍
    （``renderQuestionDiagramSvg`` 对未经校验的输入同样不信任）。
    """
    diagram = parse_question_diagram(input)
    if diagram is None:
        raise DiagramError("题图结构无效")
    body: list[str] = []
    for element in diagram["elements"]:
        element_type = element["type"]
        if element_type == "axes":
            x, y = _scaled(element["origin"])
            if element["grid"]:
                gx = 40
                while gx < _CANVAS_WIDTH:
                    body.append(f'<line x1="{gx}" y1="0" x2="{gx}" y2="{_CANVAS_HEIGHT}" class="grid"/>')
                    gx += 40
                gy = 40
                while gy < _CANVAS_HEIGHT:
                    body.append(f'<line x1="0" y1="{gy}" x2="{_CANVAS_WIDTH}" y2="{gy}" class="grid"/>')
                    gy += 40
            body.append(
                f'<line x1="18" y1="{_js_num(y)}" x2="{_CANVAS_WIDTH - 18}" y2="{_js_num(y)}" '
                'class="shape" marker-end="url(#arrow)"/>'
            )
            body.append(
                f'<line x1="{_js_num(x)}" y1="{_CANVAS_HEIGHT - 18}" x2="{_js_num(x)}" y2="18" '
                'class="shape" marker-end="url(#arrow)"/>'
            )
            body.append(
                f'<text x="{_CANVAS_WIDTH - 32}" y="{_js_num(max(20, y - 9))}" '
                f'class="axis-label">{_xml(element["xLabel"])}</text>'
            )
            body.append(
                f'<text x="{_js_num(min(_CANVAS_WIDTH - 25, x + 10))}" y="28" '
                f'class="axis-label">{_xml(element["yLabel"])}</text>'
            )
            continue
        if element_type == "line":
            x1, y1 = _scaled(element["from"])
            x2, y2 = _scaled(element["to"])
            classes = "shape" + (" dashed" if element["dashed"] else "")
            arrow = ' marker-end="url(#arrow)"' if element["arrowEnd"] else ""
            body.append(
                f'<line x1="{_js_num(x1)}" y1="{_js_num(y1)}" x2="{_js_num(x2)}" y2="{_js_num(y2)}" '
                f'class="{classes}"{arrow}/>'
            )
            midpoint = [
                (element["from"][0] + element["to"][0]) / 2,
                (element["from"][1] + element["to"][1]) / 2,
            ]
            body.append(_label_svg(element["label"], midpoint))
            continue
        if element_type == "point":
            x, y = _scaled(element["at"])
            body.append(
                f'<circle cx="{_js_num(x)}" cy="{_js_num(y)}" r="4.5" fill="#111915"/>'
                f'{_label_svg(element["label"], element["at"])}'
            )
            continue
        if element_type == "circle":
            cx, cy = _scaled(element["center"])
            radius = element["radius"] / 1000 * min(_CANVAS_WIDTH, _CANVAS_HEIGHT)
            label_at = [element["center"][0] + element["radius"], element["center"][1]]
            body.append(
                f'<circle cx="{_js_num(cx)}" cy="{_js_num(cy)}" r="{_js_num(radius)}" '
                f'class="shape" fill="none"/>{_label_svg(element["label"], label_at)}'
            )
            continue
        if element_type in ("polygon", "polyline"):
            scaled_points = (_scaled(p) for p in element["points"])
            point_list = " ".join(f"{_js_num(px)},{_js_num(py)}" for px, py in scaled_points)
            tag = "polygon" if element_type == "polygon" else "polyline"
            classes = "shape" + (" dashed" if element_type == "polyline" and element["dashed"] else "")
            arrow = ' marker-end="url(#arrow)"' if element_type == "polyline" and element["arrowEnd"] else ""
            fill = "#f7faf8" if element_type == "polygon" else "none"
            body.append(f'<{tag} points="{point_list}" class="{classes}" fill="{fill}"{arrow}/>')
            body.append(_label_svg(element["label"], element["points"][0]))
            continue
        # element_type == "text"（唯一没有 continue 的分支，与旧 JS 的 fallthrough 结构一致）
        x, y = _scaled(element["at"])
        text_body = _xml(element["text"])
        body.append(f'<text x="{_js_num(x)}" y="{_js_num(y)}" class="annotation">{text_body}</text>')

    alt = _xml(diagram["altText"])
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{_CANVAS_WIDTH}" height="{_CANVAS_HEIGHT}" '
        f'viewBox="0 0 {_CANVAS_WIDTH} {_CANVAS_HEIGHT}" role="img" aria-label="{alt}">'
        '<defs><marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" '
        'orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#17211d"/></marker>'
        "<style>.shape{stroke:#17211d;stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round}"
        ".dashed{stroke-dasharray:9 7}.grid{stroke:#dfe7e3;stroke-width:1}"
        ".axis-label,.annotation{font:18px Arial,'Noto Sans CJK SC',sans-serif;fill:#17211d}</style></defs>"
        f'<rect width="100%" height="100%" fill="white"/>{"".join(body)}</svg>'
    )


question_diagram_size = {"width": _CANVAS_WIDTH, "height": _CANVAS_HEIGHT}
