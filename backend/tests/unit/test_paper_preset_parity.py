"""``jianti_domains.papers.{presets,settings}`` 与前端 ``paper-presets.ts`` 逐项一致（R1，docs/plan/12
Task 7 附加范围，Task 9 落地）。

前端 `@jianti/domain` 的 `PAPER_PRESETS` 是四套组卷预设唯一的数据源（样式只在渲染时用，后端不排版），
后端只有一个 `PaperPreset` 枚举校验 `presetKey` 是否合法、以及回落用的 `FALLBACK_SECTIONS`（读到不合
v1 的旧设置时落回 `classroom_quiz` 的默认板块，见 `jianti_domains.papers.settings`）。任何一边改了
预设键或 `classroom_quiz` 的默认板块，另一边没跟着改，教师在前端选到的预设与后端接受的
`presetKey`/回落板块就会分叉——这里直接解析那份 TS 源码比对，照 `test_taxonomy_parity.py` 的做法
（正则取字面量，不需要起 node）。
"""

from __future__ import annotations

import re
from decimal import Decimal
from pathlib import Path

from jianti_domains.papers.presets import PaperPreset
from jianti_domains.papers.settings import FALLBACK_SECTIONS

_REPO = Path(__file__).resolve().parents[3]
_TS = _REPO / "frontend" / "packages" / "domain" / "src" / "paper" / "paper-presets.ts"

_PRESET_KEY_RE = re.compile(r'key:\s*"([a-z_]+)"')


def _source() -> str:
    return _TS.read_text(encoding="utf-8")


def _preset_block(source: str, key: str) -> str:
    """取出 ``key: "<key>"`` 所在的那个预设对象字面量（从它自己的 ``{`` 到配对的 ``}``）。"""
    marker_index = source.index(f'key: "{key}"')
    obj_start = source.rindex("{", 0, marker_index)
    depth = 0
    for index in range(obj_start, len(source)):
        char = source[index]
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                return source[obj_start : index + 1]
    raise AssertionError(f"没找到 key={key!r} 预设对象的闭括号")


def _bracketed(source: str, open_char: str, close_char: str, start: int) -> str:
    """从 ``start``（``open_char`` 的位置）起取到配对的 ``close_char`` 为止，含首尾。"""
    depth = 0
    for index in range(start, len(source)):
        char = source[index]
        if char == open_char:
            depth += 1
        elif char == close_char:
            depth -= 1
            if depth == 0:
                return source[start : index + 1]
    raise AssertionError(f"没找到从 {start} 起 {open_char!r} 的闭括号")


def _ts_sections(source: str, preset_key: str) -> list[tuple[str, tuple[str, ...], float]]:
    """取出某预设 ``sections`` 数组里每个板块的 ``(id, acceptedTypes, defaultScore)``。"""
    block = _preset_block(source, preset_key)
    sections_marker = block.index("sections:")
    sections_block = _bracketed(block, "[", "]", block.index("[", sections_marker))
    results: list[tuple[str, tuple[str, ...], float]] = []
    for match in re.finditer(
        r'id:\s*"([^"]+)".*?acceptedTypes:\s*\[([^\]]*)\].*?defaultScore:\s*([0-9.]+)',
        sections_block,
        re.S,
    ):
        section_id = match.group(1)
        accepted_types = tuple(re.findall(r'"([^"]+)"', match.group(2)))
        default_score = float(match.group(3))
        results.append((section_id, accepted_types, default_score))
    return results


def test_preset_keys_match_the_frontend() -> None:
    """四套预设键的集合两边一致（全局约束「预设 4 套，键固定」）。"""
    ts_keys = set(_PRESET_KEY_RE.findall(_source()))
    assert ts_keys == {preset.value for preset in PaperPreset}


def test_classroom_quiz_default_sections_match_fallback_sections() -> None:
    """``classroom_quiz`` 预设的默认板块（板块 id / 接受题型 / 默认分值）与后端回落板块逐项一致

    （R2：读到不合 v1 的旧设置时回落到这份默认值，全新建卷用同一份，前端 ``newPaperSettings``）。
    """
    ts_sections = _ts_sections(_source(), "classroom_quiz")
    assert len(ts_sections) == len(FALLBACK_SECTIONS)
    for (ts_id, ts_types, ts_score), section in zip(ts_sections, FALLBACK_SECTIONS, strict=True):
        assert ts_id == section.id
        assert ts_types == tuple(item.value for item in section.accepted_types)
        assert Decimal(str(ts_score)) == section.default_score
