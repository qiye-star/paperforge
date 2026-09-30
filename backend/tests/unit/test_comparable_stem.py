"""``jianti_domains.text_compare.normalize_text``：题干/选项比较态归一化的黄金测试（10f 修订 R23）。

10f 已把旧 ``comparableStem`` 逐字符移植为顶层 ``text_compare.normalize_text``，11 阶段不再写第二份
``comparable_stem``。这里只用旧 JS 实现（``lib/question-variations.ts:comparableStem``）产出的黄金值
钉住它——黄金值来自 tag `legacy-nextjs-final` 里的
tests/unit/golden/make_variation_golden.mjs（脚本已随旧系统删除，JSON 为冻结夹具），不手算不手改。
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from jianti_domains.text_compare import normalize_text

GOLDEN = json.loads((Path(__file__).parent / "golden" / "variation_golden.json").read_text(encoding="utf-8"))


def test_golden_stems_not_empty() -> None:  # 防止黄金脚本回归成静默跑空（部分/空重新生成）
    assert len(GOLDEN["stems"]) >= 8


@pytest.mark.parametrize("case", GOLDEN["stems"], ids=lambda c: c["input"])
def test_normalize_text_matches_legacy_js(case: dict[str, Any]) -> None:
    assert normalize_text(case["input"]) == case["expected"]


def test_chinese_punctuation_and_fullwidth_digits() -> None:
    # 以黄金值为准：（1）已知：x＝２，求 Y。 -> "1已知x=2求y"
    expected = next(c["expected"] for c in GOLDEN["stems"] if c["input"] == "（1）已知：x＝２，求 Y。")
    assert normalize_text("（1）已知：x＝２，求 Y。") == expected


def test_fullwidth_halfwidth_letters_are_equivalent() -> None:
    assert normalize_text("ＡＢＣ") == normalize_text("abc")


def test_empty_string() -> None:
    assert normalize_text("") == ""
