"""服务商模板与模型目录（docs/rebuild/10c §二）——纯逻辑，零 IO。

数据本身（``presets.json`` 与 models.dev 的裁剪快照）由 ``jianti_adapters.models.catalog``
读文件后翻译成这里的 dataclass；拉取服务商模型列表的 HTTP 在
``jianti_adapters.models.discovery``。本模块只做三件可以脱离网络单测的事：
按 id 在目录里找模型、把实时列表与目录合并成给前端的候选列表、美元价换算人民币。
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from decimal import ROUND_HALF_UP, Decimal
from enum import StrEnum
from typing import Literal
from urllib.parse import urlsplit

from jianti_domains.model_calls import ModelProtocol

_PRICE_QUANTUM = Decimal("0.0001")  # 与 model_profiles 的 Numeric(12, 4) 价格列一致


class ListStrategy(StrEnum):
    OPENAI = "openai"
    ANTHROPIC = "anthropic"
    #: 与 openai 相同的 ``/models`` 请求，但不要求 Key（本机 Ollama）。
    OLLAMA = "ollama"
    #: 服务商没有可用的列表接口，只给目录建议模型。
    NONE = "none"


@dataclass(frozen=True, slots=True)
class ModelPreset:
    id: str
    name: str
    protocol: ModelProtocol
    base_url: str
    list_strategy: ListStrategy
    catalog_provider_id: str | None
    logo: str | None
    region: str
    docs_url: str | None
    api_key_url: str | None
    note: str | None
    requires_api_key: bool = True
    #: 列表返回的 id 带的前缀（Gemini 是 ``models/``），用于调用时要去掉。
    strip_model_prefix: str | None = None
    list_query: tuple[tuple[str, str], ...] = ()


@dataclass(frozen=True, slots=True)
class CatalogModel:
    id: str
    name: str
    input_modalities: tuple[str, ...]
    context: int | None
    max_output: int | None
    input_usd: Decimal | None
    output_usd: Decimal | None
    cache_read_usd: Decimal | None
    cache_write_usd: Decimal | None
    reasoning: bool
    release_date: str | None

    @property
    def vision(self) -> bool:
        return "image" in self.input_modalities


@dataclass(frozen=True, slots=True)
class CatalogProvider:
    id: str
    name: str | None
    models: tuple[CatalogModel, ...]


@dataclass(frozen=True, slots=True)
class ModelCatalog:
    fetched_at: str | None
    providers: Mapping[str, CatalogProvider]

    def provider(self, provider_id: str | None) -> CatalogProvider | None:
        return self.providers.get(provider_id) if provider_id else None


@dataclass(frozen=True, slots=True)
class ListedModel:
    """服务商实时列表里的一项。除 ``id`` 外都是**可选提示**：大多数兼容服务商只返回 id；

    Anthropic 带 ``display_name``/``capabilities.image_input``；OpenRouter 带输入模态、上下文与
    价格。有提示时优先于目录。
    """

    id: str
    display_name: str | None = None
    vision: bool | None = None
    context: int | None = None
    max_output: int | None = None
    input_usd: Decimal | None = None
    output_usd: Decimal | None = None


class ListingFailure(StrEnum):
    AUTH_FAILED = "auth_failed"
    NOT_SUPPORTED = "not_supported"
    RATE_LIMITED = "rate_limited"
    PROVIDER_ERROR = "provider_error"
    REJECTED = "rejected"
    NETWORK_ERROR = "network_error"
    TIMEOUT = "timeout"
    INVALID_RESPONSE = "invalid_response"
    TOO_LARGE = "too_large"
    REDIRECTED = "redirected"


@dataclass(frozen=True, slots=True)
class ListingOutcome:
    #: 是否真的发了请求（``ListStrategy.NONE`` 时为 False）。
    attempted: bool
    models: tuple[ListedModel, ...] = ()
    failure: ListingFailure | None = None


#: 给前端的警告码：``list_<failure>``、``list_empty``、``list_not_supported_by_preset``。
DISCOVERY_WARNING_CODES: tuple[str, ...] = (
    *(f"list_{failure.value}" for failure in ListingFailure),
    "list_empty",
    "list_not_supported_by_preset",
)


@dataclass(frozen=True, slots=True)
class DiscoveredModel:
    id: str
    display_name: str | None
    vision: bool | None
    reasoning: bool | None
    context_window: int | None
    max_output: int | None
    input_price_cny: Decimal | None
    output_price_cny: Decimal | None
    cached_input_price_cny: Decimal | None
    cached_output_price_cny: Decimal | None
    source: Literal["live", "catalog"]
    catalog_matched: bool


@dataclass(frozen=True, slots=True)
class DiscoveryResult:
    listed: bool
    warning: str | None
    items: tuple[DiscoveredModel, ...]


def usd_to_cny(usd: Decimal | None, rate: Decimal) -> Decimal | None:
    """0 保持 0（免费模型），None 保持 None（未定价）——两者在成本统计里含义不同。"""
    if usd is None:
        return None
    return (usd * rate).quantize(_PRICE_QUANTUM, rounding=ROUND_HALF_UP)


def strip_prefix(model_id: str, prefix: str | None) -> str:
    if prefix and model_id.startswith(prefix):
        return model_id[len(prefix) :]
    return model_id


def match_catalog_model(model_id: str, provider: CatalogProvider | None) -> CatalogModel | None:
    """精确匹配 → 忽略大小写。**不做模糊匹配**：配错一个型号的价格比查不到更糟。"""
    if provider is None:
        return None
    lowered = model_id.lower()
    fallback: CatalogModel | None = None
    for model in provider.models:
        if model.id == model_id:
            return model
        if fallback is None and model.id.lower() == lowered:
            fallback = model
    return fallback


def _vision_rank(vision: bool | None) -> int:
    return 0 if vision is True else 1 if vision is None else 2


def _sort(items: Iterable[tuple[DiscoveredModel, str | None]]) -> tuple[DiscoveredModel, ...]:
    ordered = sorted(items, key=lambda pair: pair[0].id)
    ordered.sort(key=lambda pair: pair[1] or "", reverse=True)  # 发布日期新的在前
    ordered.sort(key=lambda pair: _vision_rank(pair[0].vision))  # 稳定排序：看图优先
    return tuple(model for model, _ in ordered)


def _from_live(
    listed: ListedModel, provider: CatalogProvider | None, strip: str | None, rate: Decimal
) -> tuple[DiscoveredModel, str | None]:
    model_id = strip_prefix(listed.id, strip)
    entry = match_catalog_model(model_id, provider)
    vision = listed.vision if listed.vision is not None else (entry.vision if entry else None)
    return (
        DiscoveredModel(
            id=model_id,
            display_name=listed.display_name or (entry.name if entry else None),
            vision=vision,
            reasoning=entry.reasoning if entry else None,
            context_window=listed.context or (entry.context if entry else None),
            max_output=listed.max_output or (entry.max_output if entry else None),
            input_price_cny=usd_to_cny(_prefer(listed.input_usd, _get(entry, "input_usd")), rate),
            output_price_cny=usd_to_cny(_prefer(listed.output_usd, _get(entry, "output_usd")), rate),
            cached_input_price_cny=usd_to_cny(_get(entry, "cache_read_usd"), rate),
            # Anthropic 的缓存写入按 cached_output 计费；留空会回退到输出价、多收钱。
            cached_output_price_cny=usd_to_cny(_get(entry, "cache_write_usd"), rate),
            source="live",
            catalog_matched=entry is not None,
        ),
        entry.release_date if entry else None,
    )


def _prefer(live: Decimal | None, catalog: Decimal | None) -> Decimal | None:
    return live if live is not None else catalog


def _get(entry: CatalogModel | None, field: str) -> Decimal | None:
    value: Decimal | None = getattr(entry, field) if entry is not None else None
    return value


def _from_catalog(entry: CatalogModel, rate: Decimal) -> tuple[DiscoveredModel, str | None]:
    return (
        DiscoveredModel(
            id=entry.id,
            display_name=entry.name,
            vision=entry.vision,
            reasoning=entry.reasoning,
            context_window=entry.context,
            max_output=entry.max_output,
            input_price_cny=usd_to_cny(entry.input_usd, rate),
            output_price_cny=usd_to_cny(entry.output_usd, rate),
            cached_input_price_cny=usd_to_cny(entry.cache_read_usd, rate),
            cached_output_price_cny=usd_to_cny(entry.cache_write_usd, rate),
            source="catalog",
            catalog_matched=True,
        ),
        entry.release_date,
    )


def build_discovery(
    outcome: ListingOutcome,
    *,
    provider: CatalogProvider | None,
    strip_model_prefix: str | None,
    rate: Decimal,
) -> DiscoveryResult:
    """实时列表拉到了就只列服务商真实返回的模型（用目录补能力与价格）；没拉到就给目录建议模型

    并附警告码，让前端解释原因——这不是错误页，教师仍然可以手填模型 id。
    """
    if outcome.attempted and outcome.failure is None and outcome.models:
        seen: set[str] = set()
        live: list[tuple[DiscoveredModel, str | None]] = []
        for listed in outcome.models:
            pair = _from_live(listed, provider, strip_model_prefix, rate)
            if pair[0].id not in seen:
                seen.add(pair[0].id)
                live.append(pair)
        return DiscoveryResult(listed=True, warning=None, items=_sort(live))

    if not outcome.attempted:
        warning = "list_not_supported_by_preset"
    elif outcome.failure is not None:
        warning = f"list_{outcome.failure.value}"
    else:
        warning = "list_empty"
    suggestions = [_from_catalog(entry, rate) for entry in provider.models] if provider else []
    return DiscoveryResult(listed=False, warning=warning, items=_sort(suggestions))


def default_list_strategy(protocol: ModelProtocol) -> ListStrategy:
    return ListStrategy.ANTHROPIC if protocol is ModelProtocol.ANTHROPIC_MESSAGES else ListStrategy.OPENAI


def find_preset(presets: Sequence[ModelPreset], preset_id: str | None) -> ModelPreset | None:
    if preset_id is None:
        return None
    return next((preset for preset in presets if preset.id == preset_id), None)


_LOOPBACK_ALIASES = {"localhost", "127.0.0.1", "::1"}


def _origin(url: str) -> tuple[str, str, int | None] | None:
    parts = urlsplit(url.strip())
    if not parts.scheme or not parts.hostname:
        return None
    host = parts.hostname.lower()
    if host in _LOOPBACK_ALIASES:
        host = "localhost"
    return parts.scheme.lower(), host, parts.port


def infer_preset(base_url: str, presets: Sequence[ModelPreset]) -> ModelPreset | None:
    """按 scheme + 主机 + 端口反推一条已保存配置来自哪个模板（卡片上显示图标用），不改表结构。"""
    target = _origin(base_url)
    if target is None:
        return None
    for preset in presets:
        if preset.base_url and _origin(preset.base_url) == target:
            return preset
    return None


def vision_model_count(provider: CatalogProvider | None) -> int:
    return sum(1 for model in provider.models if model.vision) if provider else 0
