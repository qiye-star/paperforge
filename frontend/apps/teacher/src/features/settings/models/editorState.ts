/**
 * 模型配置编辑器的纯状态（docs/rebuild/10c §3.1）：新增向导与编辑表单共用一份 reducer，
 * 外加 `buildCreatePayload` / `buildUpdatePayload` 两个出口。
 *
 * 两条容易写错的语义：
 * - **参考价只填「还没动过」的价格框**（逐字段记 touched）。新增时选模型会预填；编辑时选模型
 *   **绝不覆盖**已存的价格，只把参考价挂出来让老师自己点「使用参考价」。
 * - **PATCH 只发改动过的字段**；价格清空要显式发 `null`（不发 = 不改，§2.5）。
 */
import type {
  DiscoveredModel,
  ModelPreset,
  ModelProfile,
  ModelProfileCreate,
  ModelProfileUpdate,
  ModelProtocol,
} from "@jianti/api-client";

import {
  DEFAULT_TIMEOUT_SECONDS,
  formatPriceNumber,
  msToSeconds,
  parsePriceInput,
  parseTimeoutSeconds,
  priceInputValue,
  secondsToMs,
} from "../shared/format";

export const PRICE_FIELDS = [
  "inputPricePerMillion",
  "outputPricePerMillion",
  "cachedInputPricePerMillion",
  "cachedOutputPricePerMillion",
] as const;

export type PriceField = (typeof PRICE_FIELDS)[number];
export type PriceMap<T> = Record<PriceField, T>;
export type EditorScope = ModelProfileCreate["scope"];

/** 不需要 Key 的服务商（本机 Ollama）：后端要求非空，发一个占位值。 */
export const NO_KEY_PLACEHOLDER = "ollama";

const DISCOVERED_PRICE: Readonly<Record<PriceField, keyof DiscoveredModel>> = {
  inputPricePerMillion: "inputPriceCny",
  outputPricePerMillion: "outputPriceCny",
  cachedInputPricePerMillion: "cachedInputPriceCny",
  cachedOutputPricePerMillion: "cachedOutputPriceCny",
};

export interface EditorState {
  mode: "create" | "edit";
  presetId: string | null;
  presetName: string | null;
  requiresApiKey: boolean;
  provider: ModelProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  displayName: string;
  displayNameTouched: boolean;
  timeoutSeconds: string;
  isMultimodal: boolean;
  /** 最近一次从列表里选中的模型的 `vision`；`null` = 目录查不到；`undefined` = 手填或未选。 */
  selectedVision: boolean | null | undefined;
  scope: EditorScope;
  prices: PriceMap<string>;
  priceTouched: PriceMap<boolean>;
  /** 最近选中模型的参考价（人民币）；没选过为 `null`。 */
  referencePrices: PriceMap<number | null> | null;
}

export type EditorAction =
  | { type: "choosePreset"; preset: ModelPreset }
  | { type: "setApiKey"; value: string }
  | { type: "setBaseUrl"; value: string }
  | { type: "setProvider"; value: ModelProtocol }
  | { type: "setModelId"; value: string }
  | { type: "selectModel"; model: DiscoveredModel }
  | { type: "setDisplayName"; value: string }
  | { type: "setTimeout"; value: string }
  | { type: "setMultimodal"; value: boolean }
  | { type: "setScope"; value: EditorScope }
  | { type: "setPrice"; field: PriceField; value: string }
  | { type: "useReferencePrice"; field: PriceField }
  | { type: "clearApiKey" };

function priceMap<T>(make: (field: PriceField) => T): PriceMap<T> {
  return {
    inputPricePerMillion: make("inputPricePerMillion"),
    outputPricePerMillion: make("outputPricePerMillion"),
    cachedInputPricePerMillion: make("cachedInputPricePerMillion"),
    cachedOutputPricePerMillion: make("cachedOutputPricePerMillion"),
  };
}

export function createInitialState(scope: EditorScope): EditorState {
  return {
    mode: "create",
    presetId: null,
    presetName: null,
    requiresApiKey: true,
    provider: "openai-chat-completions",
    baseUrl: "",
    apiKey: "",
    model: "",
    displayName: "",
    displayNameTouched: false,
    timeoutSeconds: String(DEFAULT_TIMEOUT_SECONDS),
    isMultimodal: true,
    selectedVision: undefined,
    scope,
    prices: priceMap(() => ""),
    priceTouched: priceMap(() => false),
    referencePrices: null,
  };
}

export function stateFromProfile(profile: ModelProfile, preset: ModelPreset | null): EditorState {
  return {
    mode: "edit",
    presetId: profile.presetId,
    presetName: preset?.name ?? null,
    requiresApiKey: false,
    provider: profile.provider,
    baseUrl: profile.baseUrl,
    apiKey: "",
    model: profile.model,
    displayName: profile.displayName,
    // 已保存的名字是老师自己起的，选模型时不能被自动命名覆盖。
    displayNameTouched: true,
    timeoutSeconds: String(msToSeconds(profile.timeoutMs)),
    isMultimodal: profile.isMultimodal,
    selectedVision: undefined,
    scope: profile.scope === "tenant" ? "tenant" : "personal",
    prices: priceMap((field) => priceInputValue(profile[field])),
    priceTouched: priceMap(() => true),
    referencePrices: null,
  };
}

function autoName(presetName: string | null, modelLabel: string): string {
  const label = modelLabel.trim();
  if (!label) return "";
  return presetName ? `${presetName} · ${label}` : label;
}

export function editorReducer(state: EditorState, action: EditorAction): EditorState {
  switch (action.type) {
    case "choosePreset": {
      const { preset } = action;
      return {
        ...state,
        presetId: preset.id,
        presetName: preset.name,
        requiresApiKey: preset.requiresApiKey,
        provider: preset.protocol,
        baseUrl: preset.baseUrl,
        // 换服务商就丢掉上一家的 Key，免得把它发到另一家的地址去。
        apiKey: "",
        model: "",
        selectedVision: undefined,
        isMultimodal: true,
        displayName: state.displayNameTouched ? state.displayName : "",
        prices: priceMap((field) => (state.priceTouched[field] ? state.prices[field] : "")),
        referencePrices: null,
      };
    }
    case "setApiKey":
      return { ...state, apiKey: action.value };
    case "setBaseUrl":
      return { ...state, baseUrl: action.value };
    case "setProvider":
      return { ...state, provider: action.value };
    case "setModelId":
      return {
        ...state,
        model: action.value,
        selectedVision: undefined,
        displayName: state.displayNameTouched ? state.displayName : autoName(state.presetName, action.value),
      };
    case "selectModel": {
      const { model } = action;
      const reference = priceMap((field) => model[DISCOVERED_PRICE[field]] as number | null);
      const prefill = state.mode === "create";
      return {
        ...state,
        model: model.id,
        selectedVision: model.vision,
        isMultimodal: model.vision ?? (prefill ? true : state.isMultimodal),
        displayName: state.displayNameTouched
          ? state.displayName
          : autoName(state.presetName, model.displayName || model.id),
        prices: priceMap((field) => {
          if (!prefill || state.priceTouched[field]) return state.prices[field];
          const value = reference[field];
          return value === null ? "" : formatPriceNumber(value);
        }),
        referencePrices: reference,
      };
    }
    case "setDisplayName":
      return { ...state, displayName: action.value, displayNameTouched: true };
    case "setTimeout":
      return { ...state, timeoutSeconds: action.value };
    case "setMultimodal":
      return { ...state, isMultimodal: action.value };
    case "setScope":
      return { ...state, scope: action.value };
    case "setPrice":
      return {
        ...state,
        prices: { ...state.prices, [action.field]: action.value },
        priceTouched: { ...state.priceTouched, [action.field]: true },
      };
    case "useReferencePrice": {
      const value = state.referencePrices?.[action.field];
      if (value === null || value === undefined) return state;
      return {
        ...state,
        prices: { ...state.prices, [action.field]: formatPriceNumber(value) },
        priceTouched: { ...state.priceTouched, [action.field]: true },
      };
    }
    case "clearApiKey":
      return { ...state, apiKey: "" };
  }
}

export type EditorField = "displayName" | "baseUrl" | "apiKey" | "model" | "timeoutSeconds" | PriceField;
export type EditorErrors = Partial<Record<EditorField, string>>;

export type BuildResult<T> = { ok: true; payload: T } | { ok: false; errors: EditorErrors };

interface ParsedEditor {
  displayName: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  timeoutMs: number;
  prices: PriceMap<number | null>;
}

function parseEditor(state: EditorState): { ok: true; value: ParsedEditor } | { ok: false; errors: EditorErrors } {
  const errors: EditorErrors = {};
  const displayName = state.displayName.trim();
  const baseUrl = state.baseUrl.trim();
  const model = state.model.trim();
  const apiKey = state.apiKey.trim();

  if (!displayName) errors.displayName = "请填写显示名称";
  else if (displayName.length > 200) errors.displayName = "显示名称最多 200 个字";
  if (!baseUrl) errors.baseUrl = "请填写 Base URL";
  if (!model) errors.model = "请选择或填写模型 ID";
  else if (model.length > 200) errors.model = "模型 ID 最多 200 个字";
  if (state.mode === "create" && state.requiresApiKey && !apiKey) errors.apiKey = "请填写 API Key";

  const timeout = parseTimeoutSeconds(state.timeoutSeconds);
  if (!timeout.ok) errors.timeoutSeconds = timeout.error;

  const prices = priceMap<number | null>(() => null);
  for (const field of PRICE_FIELDS) {
    const parsed = parsePriceInput(state.prices[field]);
    if (parsed.ok) prices[field] = parsed.value;
    else errors[field] = parsed.error;
  }

  if (Object.keys(errors).length > 0 || !timeout.ok) return { ok: false, errors };
  return {
    ok: true,
    value: { displayName, baseUrl, model, apiKey, timeoutMs: secondsToMs(timeout.value), prices },
  };
}

export function validateEditor(state: EditorState): EditorErrors {
  const parsed = parseEditor(state);
  return parsed.ok ? {} : parsed.errors;
}

export function buildCreatePayload(state: EditorState): BuildResult<ModelProfileCreate> {
  const parsed = parseEditor(state);
  if (!parsed.ok) return parsed;
  const { value } = parsed;
  return {
    ok: true,
    payload: {
      displayName: value.displayName,
      provider: state.provider,
      scope: state.scope,
      baseUrl: value.baseUrl,
      model: value.model,
      apiKey: state.requiresApiKey ? value.apiKey : value.apiKey || NO_KEY_PLACEHOLDER,
      isMultimodal: state.isMultimodal,
      timeoutMs: value.timeoutMs,
      ...value.prices,
    },
  };
}

/** 只含改动过的字段；`{}` 表示没有要保存的修改。 */
export function buildUpdatePayload(state: EditorState, profile: ModelProfile): BuildResult<ModelProfileUpdate> {
  const parsed = parseEditor(state);
  if (!parsed.ok) return parsed;
  const { value } = parsed;
  const body: ModelProfileUpdate = {};
  if (value.displayName !== profile.displayName) body.displayName = value.displayName;
  if (state.provider !== profile.provider) body.provider = state.provider;
  if (value.baseUrl !== profile.baseUrl) body.baseUrl = value.baseUrl;
  if (value.model !== profile.model) body.model = value.model;
  if (value.apiKey) body.apiKey = value.apiKey;
  if (state.isMultimodal !== profile.isMultimodal) body.isMultimodal = state.isMultimodal;
  if (value.timeoutMs !== profile.timeoutMs) body.timeoutMs = value.timeoutMs;
  for (const field of PRICE_FIELDS) {
    if (value.prices[field] !== profile[field]) body[field] = value.prices[field];
  }
  return { ok: true, payload: body };
}
