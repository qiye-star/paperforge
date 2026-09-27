"""读服务商模板与 models.dev 裁剪快照（docs/rebuild/10c §一）。

两份数据都在 ``catalog_data/``：``presets.json`` 手工维护，``models_dev.json`` 由
``backend/scripts/refresh_model_catalog.py`` 生成（MIT，见 ``catalog_data/NOTICE.md``）。
生产环境从不在运行时拉 models.dev。
"""

from __future__ import annotations

import json
from decimal import Decimal
from functools import lru_cache
from importlib.resources import files
from typing import Any

from jianti_domains.billing.catalog import (
    CatalogModel,
    CatalogProvider,
    ListStrategy,
    ModelCatalog,
    ModelPreset,
)
from jianti_domains.model_calls import ModelProtocol


def _read(name: str) -> Any:
    return json.loads((files("jianti_adapters.models") / "catalog_data" / name).read_text(encoding="utf-8"))


def _decimal(value: Any) -> Decimal | None:
    return Decimal(str(value)) if value is not None else None


@lru_cache(maxsize=1)
def load_presets() -> tuple[ModelPreset, ...]:
    return tuple(
        ModelPreset(
            id=raw["id"],
            name=raw["name"],
            protocol=ModelProtocol(raw["protocol"]),
            base_url=raw["baseUrl"],
            list_strategy=ListStrategy(raw["listStrategy"]),
            catalog_provider_id=raw.get("catalogProviderId"),
            logo=raw.get("logo"),
            region=raw["region"],
            docs_url=raw.get("docsUrl"),
            api_key_url=raw.get("apiKeyUrl"),
            note=raw.get("note"),
            requires_api_key=bool(raw.get("requiresApiKey", True)),
            strip_model_prefix=raw.get("stripModelPrefix"),
            list_query=tuple(sorted((raw.get("listQuery") or {}).items())),
        )
        for raw in _read("presets.json")["presets"]
    )


def _model(raw: dict[str, Any]) -> CatalogModel:
    cost = raw.get("cost") or {}
    return CatalogModel(
        id=raw["id"],
        name=raw.get("name") or raw["id"],
        input_modalities=tuple(raw.get("input") or ()),
        context=raw.get("context"),
        max_output=raw.get("output"),
        input_usd=_decimal(cost.get("input")),
        output_usd=_decimal(cost.get("output")),
        cache_read_usd=_decimal(cost.get("cache_read")),
        cache_write_usd=_decimal(cost.get("cache_write")),
        reasoning=bool(raw.get("reasoning")),
        release_date=raw.get("releaseDate"),
    )


@lru_cache(maxsize=1)
def load_model_catalog() -> ModelCatalog:
    raw = _read("models_dev.json")
    providers = {
        provider_id: CatalogProvider(
            id=provider_id,
            name=body.get("name"),
            models=tuple(_model(model) for model in body.get("models") or ()),
        )
        for provider_id, body in raw["providers"].items()
    }
    return ModelCatalog(fetched_at=(raw.get("_meta") or {}).get("fetchedAt"), providers=providers)
