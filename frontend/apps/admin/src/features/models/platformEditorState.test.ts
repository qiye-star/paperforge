import { describe, expect, it } from "vitest";

import type { ModelProfile } from "@jianti/api-client";

import {
  buildCreatePayload,
  buildUpdatePayload,
  createInitialState,
  editorReducer,
  stateFromProfile,
  type EditorState,
} from "./platformEditorState";
import { makeDiscovered, makePreset, makeProfile } from "./testFixtures";

function edited(over: Partial<ModelProfile> = {}): { state: EditorState; profile: ModelProfile } {
  const profile = makeProfile(over);
  return { state: stateFromProfile(profile, makePreset()), profile };
}

describe("API Key 只写不读", () => {
  it("编辑态从空 Key 开始；没填时 PATCH 里根本没有 apiKey 键", () => {
    const { state, profile } = edited();
    expect(state.apiKey).toBe("");
    const built = buildUpdatePayload({ ...state, displayName: "改个名字" }, profile);
    expect(built).toEqual({ ok: true, payload: { displayName: "改个名字" } });
    if (built.ok) expect(Object.keys(built.payload)).not.toContain("apiKey");
  });

  it("填了新 Key 才发 apiKey（去首尾空白）；纯空白视同没填", () => {
    const { state, profile } = edited();
    const withKey = buildUpdatePayload(editorReducer(state, { type: "setApiKey", value: "  sk-new  " }), profile);
    expect(withKey).toEqual({ ok: true, payload: { apiKey: "sk-new" } });
    const blank = buildUpdatePayload(editorReducer(state, { type: "setApiKey", value: "   " }), profile);
    expect(blank).toEqual({ ok: true, payload: {} });
  });

  it("保存成功后清掉输入框里的 Key", () => {
    const { state } = edited();
    const typed = editorReducer(state, { type: "setApiKey", value: "sk-new" });
    expect(editorReducer(typed, { type: "clearApiKey" }).apiKey).toBe("");
  });

  it("换服务商模板就丢掉上一家的 Key", () => {
    const typed = editorReducer(createInitialState(), { type: "setApiKey", value: "sk-a" });
    const next = editorReducer(typed, { type: "choosePreset", preset: makePreset({ id: "deepseek", name: "DeepSeek" }) });
    expect(next.apiKey).toBe("");
  });
});

describe("新增", () => {
  it("需要 Key 的服务商不填 Key 会报字段错误", () => {
    const state = editorReducer(createInitialState(), { type: "choosePreset", preset: makePreset() });
    const built = buildCreatePayload({ ...state, displayName: "x", model: "gpt-4o" });
    expect(built.ok).toBe(false);
    if (!built.ok) expect(built.errors.apiKey).toBe("请填写 API Key");
  });

  it("本机服务（不要 Key）发占位 Key；请求体没有 scope", () => {
    const state = editorReducer(createInitialState(), {
      type: "choosePreset",
      preset: makePreset({ id: "ollama", name: "Ollama", baseUrl: "http://localhost:11434/v1", requiresApiKey: false }),
    });
    const built = buildCreatePayload({ ...state, displayName: "本机", model: "llava" });
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.payload.apiKey).toBe("ollama");
      expect(built.payload).not.toHaveProperty("scope");
    }
  });

  it("选模型时按参考价预填空着的价格框；已手动改过的框不覆盖", () => {
    let state = editorReducer(createInitialState(), { type: "choosePreset", preset: makePreset() });
    state = editorReducer(state, { type: "setPrice", field: "inputPricePerMillion", value: "1.5" });
    state = editorReducer(state, { type: "selectModel", model: makeDiscovered() });
    expect(state.prices.inputPricePerMillion).toBe("1.5");
    expect(state.prices.outputPricePerMillion).toBe("72");
    expect(state.referencePrices?.inputPricePerMillion).toBe(18);
    state = editorReducer(state, { type: "useReferencePrice", field: "inputPricePerMillion" });
    expect(state.prices.inputPricePerMillion).toBe("18");
  });
});

describe("价格清空", () => {
  it("把价格框清空发显式 null（不发 = 不改）", () => {
    const { state, profile } = edited();
    const cleared = editorReducer(state, { type: "setPrice", field: "inputPricePerMillion", value: "" });
    const built = buildUpdatePayload(cleared, profile);
    expect(built).toEqual({ ok: true, payload: { inputPricePerMillion: null } });
    if (built.ok) expect(built.payload).not.toHaveProperty("outputPricePerMillion");
  });

  it("没动过的价格不进 PATCH；改成新值发数字", () => {
    const { state, profile } = edited();
    expect(buildUpdatePayload(state, profile)).toEqual({ ok: true, payload: {} });
    const changed = editorReducer(state, { type: "setPrice", field: "outputPricePerMillion", value: "60" });
    expect(buildUpdatePayload(changed, profile)).toEqual({ ok: true, payload: { outputPricePerMillion: 60 } });
  });

  it("编辑时选新模型只挂参考价，绝不覆盖已存价格", () => {
    const { state } = edited();
    const next = editorReducer(state, { type: "selectModel", model: makeDiscovered({ id: "gpt-4.1", inputPriceCny: 99 }) });
    expect(next.prices.inputPricePerMillion).toBe("18");
    expect(next.referencePrices?.inputPricePerMillion).toBe(99);
  });

  it("负数与非数字被拒", () => {
    const { state, profile } = edited();
    const bad = editorReducer(state, { type: "setPrice", field: "inputPricePerMillion", value: "-1" });
    const built = buildUpdatePayload(bad, profile);
    expect(built.ok).toBe(false);
    if (!built.ok) expect(built.errors.inputPricePerMillion).toBe("价格不能为负数");
  });
});
