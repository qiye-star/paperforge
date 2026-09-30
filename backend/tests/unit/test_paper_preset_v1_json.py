"""``preset_v1.json`` 的形状与前后端一致性（阶段 14 D3，E4）。

数据源是前端冻结的 ``PAPER_PRESETS``；前端有一条对称的黄金测试
（``paper-preset-v1.test.ts``）断言「JSON 深度等于 TS 常量」。这里断言后端这一侧：键集合等于
``PaperPreset`` 枚举、每套定义都能通过严格形状模型且往返不变、``style`` 的键集合等于
``paper-style.ts::PaperStyle`` 类型的字段集合、播种加载器给出同样的东西。
"""

from __future__ import annotations

import json
import re
from importlib import resources
from pathlib import Path
from typing import Any

import pytest

from jianti_adapters.admin.seed_paper_presets import load_v1_presets
from jianti_domains.papers.preset_definition import STYLE_KEYS, PaperPresetDefinition
from jianti_domains.papers.presets import PaperPreset

_REPO = Path(__file__).resolve().parents[3]
_STYLE_TS = _REPO / "frontend" / "packages" / "domain" / "src" / "paper" / "paper-style.ts"


def _raw() -> dict[str, Any]:
    text = resources.files("jianti_domains.papers").joinpath("preset_v1.json").read_text(encoding="utf-8")
    return dict(json.loads(text))


def test_keys_are_exactly_the_preset_enum_in_order() -> None:
    assert [item["key"] for item in _raw()["presets"]] == [
        "zhongkao_math",
        "gaokao_math",
        "daily_homework",
        "classroom_quiz",
    ]
    assert {item["key"] for item in _raw()["presets"]} == {member.value for member in PaperPreset}


@pytest.mark.parametrize("item", _raw()["presets"], ids=lambda item: item["key"])
def test_each_definition_validates_and_roundtrips(item: dict[str, Any]) -> None:
    body = {name: value for name, value in item.items() if name != "key"}
    definition = PaperPresetDefinition.from_stored(body)
    assert definition.to_stored() == body
    assert set(body) == {"name", "description", "style", "compact", "notice", "infoFields", "sections"}


def test_style_keys_equal_the_typescript_paper_style_type() -> None:
    source = _STYLE_TS.read_text(encoding="utf-8")
    block = re.search(r"export type PaperStyle = \{(.*?)\n\};", source, re.DOTALL)
    assert block is not None
    ts_keys = set(re.findall(r"^\s{2}([a-zA-Z]+):", block.group(1), re.MULTILINE))
    assert ts_keys == STYLE_KEYS
    for item in _raw()["presets"]:
        assert set(item["style"]) == ts_keys


def test_seed_loader_matches_raw_json() -> None:
    loaded = load_v1_presets()
    raw = _raw()["presets"]
    assert [key for key, _ in loaded] == [item["key"] for item in raw]
    for (key, definition), item in zip(loaded, raw, strict=True):
        assert key == item["key"]
        assert definition.to_stored() == {name: value for name, value in item.items() if name != "key"}


def test_int_and_float_are_preserved() -> None:
    zhongkao = dict(load_v1_presets())["zhongkao_math"].to_stored()
    assert zhongkao["style"]["bodySize"] == 10.5
    assert isinstance(zhongkao["style"]["marginTop"], int)
    assert zhongkao["sections"][2]["scoreSequence"] == [10, 10, 10, 10, 12, 12, 14]
