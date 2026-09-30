/** 运营端模型池测试共用的契约夹具（字段齐全，类型直接来自生成的 OpenAPI）。 */
import type { DiscoveredModel, DiscoverModelsResult, ModelPreset, ModelProfile } from "@jianti/api-client";

export function makeProfile(over: Partial<ModelProfile> = {}): ModelProfile {
  return {
    id: "p-1",
    displayName: "平台 · GPT-4o",
    provider: "openai-chat-completions",
    scope: "platform",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o",
    apiKeyMask: "sk-****abcd",
    isMultimodal: true,
    enabled: true,
    isDefault: false,
    timeoutMs: 90_000,
    inputPricePerMillion: 18,
    outputPricePerMillion: 72,
    cachedInputPricePerMillion: null,
    cachedOutputPricePerMillion: null,
    lastTestStatus: null,
    lastTestMessage: null,
    lastTestedAt: null,
    createdBy: "u-1",
    canManage: true,
    presetId: "openai",
    createdAt: "2026-09-01T00:00:00Z",
    updatedAt: "2026-09-01T00:00:00Z",
    ...over,
  };
}

export function makePreset(over: Partial<ModelPreset> = {}): ModelPreset {
  return {
    id: "openai",
    name: "OpenAI",
    protocol: "openai-chat-completions",
    baseUrl: "https://api.openai.com/v1",
    listStrategy: "openai",
    catalogProviderId: "openai",
    logo: "openai",
    region: "global",
    docsUrl: null,
    apiKeyUrl: "https://platform.openai.com/api-keys",
    note: "GPT 系列",
    requiresApiKey: true,
    visionModelCount: 12,
    ...over,
  };
}

export const PRESETS: readonly ModelPreset[] = [
  makePreset(),
  makePreset({
    id: "ollama",
    name: "Ollama（本机）",
    baseUrl: "http://localhost:11434/v1",
    listStrategy: "ollama",
    catalogProviderId: null,
    logo: "ollama",
    region: "local",
    apiKeyUrl: null,
    requiresApiKey: false,
    visionModelCount: 0,
  }),
];

export function makeDiscovered(over: Partial<DiscoveredModel> = {}): DiscoveredModel {
  return {
    id: "gpt-4o",
    displayName: "GPT-4o",
    vision: true,
    reasoning: false,
    contextWindow: 128_000,
    maxOutput: 16_384,
    inputPriceCny: 18,
    outputPriceCny: 72,
    cachedInputPriceCny: 9,
    cachedOutputPriceCny: null,
    source: "live",
    catalogMatched: true,
    ...over,
  };
}

export function makeDiscovery(items: DiscoveredModel[], over: Partial<DiscoverModelsResult> = {}): DiscoverModelsResult {
  return {
    listed: true,
    warningCode: null,
    items,
    usdToCnyRate: 7.2,
    catalogFetchedAt: "2026-09-20T00:00:00Z",
    ...over,
  };
}
