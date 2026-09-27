"""刷新模型目录快照（docs/rebuild/10c §一）：从 models.dev（MIT）拉 api.json，只保留
presets.json 用到的服务商与所需字段，写进 jianti_adapters/models/catalog_data/models_dev.json。

生产环境从不在运行时拉 models.dev——只用仓库里的这份快照，改了就重新提交。

    uv run python scripts/refresh_model_catalog.py              # 联网拉最新
    uv run python scripts/refresh_model_catalog.py --from api.json   # 用已下载的文件
"""

from __future__ import annotations

import argparse
import json
import urllib.request
from pathlib import Path
from typing import Any

from jianti_core.time import now

SOURCE_URL = "https://models.dev/api.json"
# models.dev 对 Python 默认 UA 返回 403。
USER_AGENT = "jianti-catalog-refresh/1.0"
BACKEND = Path(__file__).resolve().parents[1]
DATA_DIR = BACKEND / "packages/jianti-adapters/src/jianti_adapters/models/catalog_data"


_COST_KEYS = ("input", "output", "cache_read", "cache_write")


def _trim_model(raw: dict[str, Any]) -> dict[str, Any]:
    cost = raw.get("cost") or {}
    limit = raw.get("limit") or {}
    return {
        "id": raw["id"],
        "name": raw.get("name") or raw["id"],
        "input": list((raw.get("modalities") or {}).get("input") or []),
        "context": limit.get("context"),
        "output": limit.get("output"),
        "cost": {k: cost[k] for k in _COST_KEYS if cost.get(k) is not None},
        "reasoning": bool(raw.get("reasoning")),
        "releaseDate": raw.get("release_date"),
    }


def build_snapshot(api: dict[str, Any], provider_ids: list[str]) -> dict[str, Any]:
    providers: dict[str, Any] = {}
    for provider_id in provider_ids:
        raw = api.get(provider_id)
        if raw is None:
            raise SystemExit(f"models.dev 里找不到服务商 {provider_id!r}，检查 presets.json")
        models = sorted((_trim_model(m) for m in (raw.get("models") or {}).values()), key=lambda m: m["id"])
        providers[provider_id] = {
            "id": provider_id,
            "name": raw.get("name"),
            "api": raw.get("api"),
            "npm": raw.get("npm"),
            "doc": raw.get("doc"),
            "models": models,
        }
    return {
        "_meta": {
            "source": SOURCE_URL,
            "license": "MIT, Copyright (c) 2025 models.dev — see NOTICE.md",
            "fetchedAt": now().isoformat(timespec="seconds"),
            "currency": "USD per 1M tokens",
        },
        "providers": providers,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--from", dest="source_file", type=Path, help="本地 api.json，不联网")
    args = parser.parse_args()

    if args.source_file:
        api = json.loads(args.source_file.read_text(encoding="utf-8"))
    else:
        request = urllib.request.Request(SOURCE_URL, headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(request, timeout=60) as response:  # noqa: S310 - 固定 https 地址
            api = json.loads(response.read().decode("utf-8"))

    presets = json.loads((DATA_DIR / "presets.json").read_text(encoding="utf-8"))["presets"]
    provider_ids = sorted({p["catalogProviderId"] for p in presets if p.get("catalogProviderId")})
    snapshot = build_snapshot(api, provider_ids)

    out = DATA_DIR / "models_dev.json"
    out.write_text(json.dumps(snapshot, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    counts = {pid: len(p["models"]) for pid, p in snapshot["providers"].items()}
    print(f"wrote {out} ({out.stat().st_size // 1024} KiB): {counts}")


if __name__ == "__main__":
    main()
