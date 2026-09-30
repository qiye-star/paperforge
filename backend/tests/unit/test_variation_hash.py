"""``jianti_domains.bank.variation_hash``：变式内容哈希（docs/rebuild/11 §3，风险 R3）。

黄金值由 tag `legacy-nextjs-final` 里的
tests/unit/golden/make_variation_golden.mjs（脚本已随旧系统删除，JSON 为冻结夹具） 跑旧 JS 实现
（lib/variation-workflow.ts:variationSourceContentHash）产出，逐字节比对，不手算不手改。
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from jianti_domains.bank.variation_hash import (
    SourceSnapshot,
    asset_hash_key,
    sorted_tag_names,
    variation_source_hash,
)

GOLDEN = json.loads((Path(__file__).parent / "golden" / "variation_golden.json").read_text(encoding="utf-8"))


def test_golden_hashes_not_empty() -> None:  # 防止黄金脚本回归成静默跑空（部分/空重新生成）
    assert len(GOLDEN["hashes"]) >= 4


@pytest.mark.parametrize("case", GOLDEN["hashes"], ids=lambda c: c["payload"]["id"])
def test_hash_matches_legacy_js_byte_for_byte(case: dict[str, Any]) -> None:
    p = case["payload"]
    snapshot = SourceSnapshot(
        id=p["id"],
        type=p["type"],
        stem=p["stem"],
        options=p["options"],
        answer=p["answer"],
        analysis=p["analysis"],
        tags=p["tags"],
        assets=p["assets"],
    )
    assert variation_source_hash(snapshot) == case["expected"]


def _snap(**overrides: object) -> SourceSnapshot:
    base: dict[str, object] = dict(
        id="q1",
        type="single",
        stem="题干",
        options=[{"key": "A", "content": "1"}],
        answer="A",
        analysis="",
        tags=["函数"],
        assets=[],
    )
    base.update(overrides)
    return SourceSnapshot(**base)  # type: ignore[arg-type]


def test_none_options_hash_as_empty_list() -> None:  # 旧实现 `options ?? []`（R12）
    assert variation_source_hash(_snap(options=None)) == variation_source_hash(_snap(options=[]))


@pytest.mark.parametrize(
    "field,value",
    [
        ("type", "multiple"),
        ("stem", "题干2"),
        ("answer", "B"),
        ("analysis", "新解析"),
        ("tags", ["函数", "方程"]),
        ("assets", ["k"]),
        ("options", [{"key": "A", "content": "2"}]),
    ],
)
def test_any_field_change_changes_hash(field: str, value: object) -> None:
    assert variation_source_hash(_snap(**{field: value})) != variation_source_hash(_snap())


def test_option_order_matters() -> None:
    options = [{"key": "A", "content": "1"}, {"key": "B", "content": "2"}]
    reversed_options = options[::-1]
    forward = variation_source_hash(_snap(options=options))
    backward = variation_source_hash(_snap(options=reversed_options))
    assert forward != backward


def test_tag_names_sort_by_code_point() -> None:
    assert sorted_tag_names(["函数", "Algebra", "a", "三角"]) == ["Algebra", "a", "三角", "函数"]


def test_asset_key_prefers_crop_then_source_then_id() -> None:  # 规格 §3.3 的 `or` 链
    assert asset_hash_key(crop_key="c", source_key="s", asset_id="i") == "c"
    assert asset_hash_key(crop_key=None, source_key="s", asset_id="i") == "s"
    assert asset_hash_key(crop_key=None, source_key=None, asset_id="i") == "i"
