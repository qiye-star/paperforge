"""仓库里的模板与 models.dev 快照（docs/rebuild/10c §一）：刷新脚本或手改之后这几条要一直成立。"""

from __future__ import annotations

from importlib.resources import files

from jianti_adapters.models.catalog import load_model_catalog, load_presets
from jianti_domains.billing.base_url import normalize_base_url
from jianti_domains.billing.catalog import ListStrategy, infer_preset

#: 前端 providerLogos.ts 静态导入的图标集合（@lobehub/icons-static-svg 的文件名）。
KNOWN_LOGOS = {
    "openai", "claude-color", "gemini-color", "deepseek-color", "qwen-color", "zhipu-color",
    "kimi-color", "doubao-color", "minimax-color", "siliconcloud-color", "openrouter", "ollama",
}  # fmt: skip

_DATA = files("jianti_adapters.models") / "catalog_data"


def test_preset_ids_are_unique_and_base_urls_are_valid() -> None:
    presets = load_presets()
    ids = [preset.id for preset in presets]
    assert len(ids) == len(set(ids))
    for preset in presets:
        if preset.base_url:
            assert normalize_base_url(preset.base_url) == preset.base_url.rstrip("/")
            assert infer_preset(preset.base_url, presets) is preset


def test_every_preset_logo_is_a_known_icon() -> None:
    assert {preset.logo for preset in load_presets() if preset.logo} <= KNOWN_LOGOS


def test_only_ollama_skips_the_api_key() -> None:
    assert [p.id for p in load_presets() if not p.requires_api_key] == ["ollama"]
    assert next(p for p in load_presets() if p.id == "ollama").list_strategy is ListStrategy.OLLAMA


def test_snapshot_providers_match_presets_exactly() -> None:
    wanted = {p.catalog_provider_id for p in load_presets() if p.catalog_provider_id}
    assert set(load_model_catalog().providers) == wanted


def test_openrouter_is_not_vendored() -> None:
    """OpenRouter 条款禁止转存其数据——只实时拉取。"""
    assert "openrouter" not in load_model_catalog().providers
    assert next(p for p in load_presets() if p.id == "openrouter").catalog_provider_id is None


def test_snapshot_is_sane() -> None:
    catalog = load_model_catalog()
    assert catalog.fetched_at
    models = [m for provider in catalog.providers.values() for m in provider.models]
    assert len(models) > 100
    assert any(m.vision for m in models)
    for model in models:
        for price in (model.input_usd, model.output_usd, model.cache_read_usd, model.cache_write_usd):
            assert price is None or price >= 0


def test_snapshot_size_and_license_notice() -> None:
    assert len((_DATA / "models_dev.json").read_bytes()) < 400 * 1024
    notice = (_DATA / "NOTICE.md").read_text(encoding="utf-8")
    assert "models.dev" in notice
    assert "MIT License" in notice
