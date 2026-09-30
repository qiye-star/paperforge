"""变式内容哈希（docs/rebuild/11 §3，风险 R3）。与旧 lib/variation-workflow.ts:variationSourceContentHash
逐字节一致：键顺序即下方 payload 字面顺序；separators=(",", ":")；ensure_ascii=False；UTF-8 编码后 sha256。

黄金测试见 tests/unit/test_variation_hash.py + tests/unit/golden/variation_golden.json（由
tag `legacy-nextjs-final` 里的
tests/unit/golden/make_variation_golden.mjs
（脚本已随旧系统删除，JSON 为冻结夹具） 跑旧 JS 实现产出，不许手算/手改）。
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True, slots=True)
class SourceSnapshot:
    id: str
    type: str
    stem: str
    options: list[Any] | None
    answer: str
    analysis: str
    tags: list[str]
    assets: list[str]


def asset_hash_key(*, crop_key: str | None, source_key: str | None, asset_id: str) -> str:
    """旧实现 `asset.cropKey ?? asset.sourceKey ?? asset.id`（规格 §3.3 的 `or` 链）。"""
    return crop_key or source_key or asset_id


def sorted_tag_names(names: Iterable[str]) -> list[str]:
    """Unicode 码点序 = 旧 SQLite ``ORDER BY t.name`` 的二进制序（UTF-8 字节序与码点序一致）。

    不能交给 PG ``ORDER BY``——库排序规则可能是 zh_CN。
    """
    return sorted(names)


def variation_source_hash(snapshot: SourceSnapshot) -> str:
    """与旧 JS ``variationSourceContentHash`` 逐字节一致的 sha256 十六进制摘要。

    ``options`` 用 ``or []``（旧实现 `options ?? []`，R12）；键顺序固定为下方字面顺序，
    不能用 dict 推导/排序打乱——JS ``JSON.stringify`` 按对象字面量的插入顺序序列化。
    """
    payload = {
        "id": snapshot.id,
        "type": snapshot.type,
        "stem": snapshot.stem,
        "options": snapshot.options or [],
        "answer": snapshot.answer,
        "analysis": snapshot.analysis,
        "tags": snapshot.tags,
        "assets": snapshot.assets,
    }
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()
