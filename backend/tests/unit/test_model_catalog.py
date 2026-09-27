"""模型目录的纯逻辑（docs/rebuild/10c §2.2）：匹配、换算、实时列表与目录合并、模板反推。"""

from __future__ import annotations

from decimal import Decimal

import pytest

from jianti_domains.billing.catalog import (
    DISCOVERY_WARNING_CODES,
    CatalogModel,
    CatalogProvider,
    ListedModel,
    ListingFailure,
    ListingOutcome,
    ListStrategy,
    ModelPreset,
    build_discovery,
    default_list_strategy,
    find_preset,
    infer_preset,
    match_catalog_model,
    usd_to_cny,
    vision_model_count,
)
from jianti_domains.billing.protocols import models_endpoint_for
from jianti_domains.model_calls import ModelProtocol

RATE = Decimal("7.2")


def _model(
    model_id: str,
    *,
    vision: bool = True,
    release: str | None = "2025-01-01",
    input_usd: str | None = "1",
    output_usd: str | None = "2",
    cache_read: str | None = None,
    cache_write: str | None = None,
) -> CatalogModel:
    return CatalogModel(
        id=model_id,
        name=model_id.upper(),
        input_modalities=("text", "image") if vision else ("text",),
        context=128000,
        max_output=8192,
        input_usd=Decimal(input_usd) if input_usd is not None else None,
        output_usd=Decimal(output_usd) if output_usd is not None else None,
        cache_read_usd=Decimal(cache_read) if cache_read is not None else None,
        cache_write_usd=Decimal(cache_write) if cache_write is not None else None,
        reasoning=False,
        release_date=release,
    )


PROVIDER = CatalogProvider(
    id="alibaba-cn",
    name="Alibaba",
    models=(
        _model("qwen-vl-max", release="2024-04-08", input_usd="0.23", output_usd="0.574"),
        _model("qwen-max", vision=False, release="2024-09-01"),
        _model("Qwen-VL-Plus", release="2025-01-01"),
    ),
)


def _preset(preset_id: str, base_url: str, **kwargs: object) -> ModelPreset:
    fields: dict[str, object] = {
        "id": preset_id,
        "name": preset_id,
        "protocol": ModelProtocol.OPENAI_CHAT_COMPLETIONS,
        "base_url": base_url,
        "list_strategy": ListStrategy.OPENAI,
        "catalog_provider_id": None,
        "logo": None,
        "region": "cn",
        "docs_url": None,
        "api_key_url": None,
        "note": None,
    }
    fields.update(kwargs)
    return ModelPreset(**fields)  # type: ignore[arg-type]


# ── 换算 ──────────────────────────────────────────────────────────────────


def test_usd_to_cny_quantizes_to_four_places() -> None:
    assert usd_to_cny(Decimal("0.574"), RATE) == Decimal("4.1328")
    assert usd_to_cny(Decimal("0.00001"), RATE) == Decimal("0.0001")


def test_usd_to_cny_keeps_zero_and_none_distinct() -> None:
    assert usd_to_cny(Decimal("0"), RATE) == Decimal("0.0000")
    assert usd_to_cny(None, RATE) is None


# ── 匹配 ──────────────────────────────────────────────────────────────────


def test_match_exact_then_case_insensitive() -> None:
    assert match_catalog_model("qwen-vl-max", PROVIDER) is PROVIDER.models[0]
    assert match_catalog_model("qwen-vl-plus", PROVIDER) is PROVIDER.models[2]


def test_match_does_not_fuzzy_match() -> None:
    assert match_catalog_model("qwen-vl-max-latest", PROVIDER) is None
    assert match_catalog_model("qwen-vl-max", None) is None


# ── 合并 ──────────────────────────────────────────────────────────────────


def test_live_list_is_enriched_from_catalog_and_sorted_vision_first() -> None:
    outcome = ListingOutcome(
        attempted=True,
        models=(ListedModel(id="qwen-max"), ListedModel(id="qwen-vl-max"), ListedModel(id="unknown-model")),
    )
    result = build_discovery(outcome, provider=PROVIDER, strip_model_prefix=None, rate=RATE)
    assert result.listed is True
    assert result.warning is None
    assert [item.id for item in result.items] == ["qwen-vl-max", "unknown-model", "qwen-max"]
    vl = result.items[0]
    assert (vl.vision, vl.source, vl.catalog_matched) == (True, "live", True)
    assert vl.input_price_cny == Decimal("1.6560")
    assert vl.output_price_cny == Decimal("4.1328")
    unknown = result.items[1]
    assert (unknown.vision, unknown.catalog_matched, unknown.input_price_cny) == (None, False, None)


def test_live_hints_win_over_catalog() -> None:
    outcome = ListingOutcome(
        attempted=True,
        models=(
            ListedModel(id="qwen-vl-max", display_name="Live name", vision=False, input_usd=Decimal("1")),
        ),
    )
    item = build_discovery(outcome, provider=PROVIDER, strip_model_prefix=None, rate=RATE).items[0]
    assert item.display_name == "Live name"
    assert item.vision is False
    assert item.input_price_cny == Decimal("7.2000")
    assert item.output_price_cny == Decimal("4.1328")  # 实时没给输出价，回退目录


def test_cache_prices_map_read_to_cached_input_and_write_to_cached_output() -> None:
    provider = CatalogProvider(
        id="anthropic", name=None, models=(_model("claude-x", cache_read="0.3", cache_write="3.75"),)
    )
    item = build_discovery(
        ListingOutcome(attempted=True, models=(ListedModel(id="claude-x"),)),
        provider=provider,
        strip_model_prefix=None,
        rate=RATE,
    ).items[0]
    assert item.cached_input_price_cny == Decimal("2.1600")
    assert item.cached_output_price_cny == Decimal("27.0000")


def test_model_prefix_is_stripped_before_matching_and_in_result() -> None:
    provider = CatalogProvider(id="google", name=None, models=(_model("gemini-2.5-flash"),))
    outcome = ListingOutcome(attempted=True, models=(ListedModel(id="models/gemini-2.5-flash"),))
    item = build_discovery(outcome, provider=provider, strip_model_prefix="models/", rate=RATE).items[0]
    assert item.id == "gemini-2.5-flash"
    assert item.catalog_matched is True


def test_duplicate_ids_after_stripping_are_collapsed() -> None:
    outcome = ListingOutcome(attempted=True, models=(ListedModel(id="models/a"), ListedModel(id="a")))
    result = build_discovery(outcome, provider=None, strip_model_prefix="models/", rate=RATE)
    assert [item.id for item in result.items] == ["a"]


@pytest.mark.parametrize(
    ("outcome", "warning"),
    [
        (ListingOutcome(attempted=False), "list_not_supported_by_preset"),
        (ListingOutcome(attempted=True, failure=ListingFailure.AUTH_FAILED), "list_auth_failed"),
        (ListingOutcome(attempted=True, failure=ListingFailure.TIMEOUT), "list_timeout"),
        (ListingOutcome(attempted=True), "list_empty"),
    ],
)
def test_failed_listing_falls_back_to_catalog_suggestions(outcome: ListingOutcome, warning: str) -> None:
    result = build_discovery(outcome, provider=PROVIDER, strip_model_prefix=None, rate=RATE)
    assert result.listed is False
    assert result.warning == warning
    assert warning in DISCOVERY_WARNING_CODES
    assert {item.source for item in result.items} == {"catalog"}
    assert [item.id for item in result.items] == ["Qwen-VL-Plus", "qwen-vl-max", "qwen-max"]


def test_failed_listing_without_catalog_gives_empty_suggestions() -> None:
    result = build_discovery(
        ListingOutcome(attempted=True, failure=ListingFailure.NETWORK_ERROR),
        provider=None,
        strip_model_prefix=None,
        rate=RATE,
    )
    assert (result.listed, result.warning, result.items) == (False, "list_network_error", ())


# ── 模板 ──────────────────────────────────────────────────────────────────


def test_infer_preset_matches_scheme_host_and_port() -> None:
    presets = [
        _preset("dashscope", "https://dashscope.aliyuncs.com/compatible-mode/v1"),
        _preset("ollama", "http://localhost:11434/v1"),
        _preset("custom", ""),
    ]
    assert infer_preset("https://DashScope.aliyuncs.com/compatible-mode/v1/", presets) is presets[0]
    assert infer_preset("http://127.0.0.1:11434/v1", presets) is presets[1]
    assert infer_preset("http://localhost:8080/v1", presets) is None
    assert infer_preset("https://api.example.com/v1", presets) is None
    assert infer_preset("", presets) is None


def test_find_preset_and_default_strategy() -> None:
    presets = [_preset("a", "https://a.example.com")]
    assert find_preset(presets, "a") is presets[0]
    assert find_preset(presets, "b") is None
    assert find_preset(presets, None) is None
    assert default_list_strategy(ModelProtocol.ANTHROPIC_MESSAGES) is ListStrategy.ANTHROPIC
    assert default_list_strategy(ModelProtocol.OPENAI_RESPONSES) is ListStrategy.OPENAI


def test_vision_model_count() -> None:
    assert vision_model_count(PROVIDER) == 2
    assert vision_model_count(None) == 0


@pytest.mark.parametrize(
    ("base_url", "expected"),
    [
        ("https://api.openai.com/v1", "https://api.openai.com/v1/models"),
        ("https://api.openai.com/v1/", "https://api.openai.com/v1/models"),
        ("https://api.openai.com/v1/chat/completions", "https://api.openai.com/v1/models"),
        ("https://api.anthropic.com/v1/messages", "https://api.anthropic.com/v1/models"),
        ("https://api.deepseek.com", "https://api.deepseek.com/models"),
    ],
)
def test_models_endpoint_for(base_url: str, expected: str) -> None:
    assert models_endpoint_for(base_url) == expected
