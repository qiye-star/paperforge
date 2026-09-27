import { describe, expect, it } from "vitest";

import {
  buildCreatePayload,
  buildUpdatePayload,
  createInitialState,
  editorReducer,
  NO_KEY_PLACEHOLDER,
  stateFromProfile,
  type EditorAction,
  type EditorState,
} from "./editorState";
import { makeDiscovered, makePreset, makeProfile, PRESETS } from "./testFixtures";

function run(state: EditorState, ...actions: EditorAction[]): EditorState {
  return actions.reduce(editorReducer, state);
}

const OPENAI = PRESETS[0]!;
const OLLAMA = PRESETS.find((preset) => preset.id === "ollama")!;

function readyCreateState(): EditorState {
  return run(
    createInitialState("personal"),
    { type: "choosePreset", preset: OPENAI },
    { type: "setApiKey", value: "  sk-secret  " },
    { type: "selectModel", model: makeDiscovered() },
  );
}

describe("选服务商", () => {
  it("带出协议与 Base URL，清掉上一家的 Key 与模型", () => {
    const anthropic = makePreset({
      id: "anthropic",
      name: "Anthropic Claude",
      protocol: "anthropic-messages",
      baseUrl: "https://api.anthropic.com/v1",
    });
    const state = run(readyCreateState(), { type: "choosePreset", preset: anthropic });
    expect(state.provider).toBe("anthropic-messages");
    expect(state.baseUrl).toBe("https://api.anthropic.com/v1");
    expect(state.apiKey).toBe("");
    expect(state.model).toBe("");
    expect(state.prices.inputPricePerMillion).toBe("");
    expect(state.displayName).toBe("");
  });
});

describe("选模型：参考价只填没动过的框", () => {
  it("新增时预填四个价格、看图能力与自动命名", () => {
    const state = readyCreateState();
    expect(state.model).toBe("gpt-4o");
    expect(state.isMultimodal).toBe(true);
    expect(state.displayName).toBe("OpenAI · GPT-4o");
    expect(state.prices).toEqual({
      inputPricePerMillion: "18",
      outputPricePerMillion: "72",
      cachedInputPricePerMillion: "9",
      cachedOutputPricePerMillion: "",
    });
  });

  it("老师改过的价格与名称不被下一次选择覆盖，没改过的跟着换", () => {
    const state = run(
      readyCreateState(),
      { type: "setPrice", field: "inputPricePerMillion", value: "20" },
      { type: "setDisplayName", value: "我的识题模型" },
      {
        type: "selectModel",
        model: makeDiscovered({ id: "gpt-4.1", displayName: null, inputPriceCny: 14.4, outputPriceCny: 57.6 }),
      },
    );
    expect(state.prices.inputPricePerMillion).toBe("20");
    expect(state.prices.outputPricePerMillion).toBe("57.6");
    expect(state.displayName).toBe("我的识题模型");
    expect(state.referencePrices?.inputPricePerMillion).toBe(14.4);
  });

  it("vision 为 null 时新增默认勾选「支持看图」并记下未确认", () => {
    const state = run(createInitialState("personal"), { type: "choosePreset", preset: OPENAI }, {
      type: "selectModel",
      model: makeDiscovered({ vision: null }),
    });
    expect(state.isMultimodal).toBe(true);
    expect(state.selectedVision).toBeNull();
  });

  it("vision 为 false 时取消勾选", () => {
    const state = run(readyCreateState(), { type: "selectModel", model: makeDiscovered({ id: "o3-mini", vision: false }) });
    expect(state.isMultimodal).toBe(false);
  });

  it("编辑时选模型绝不覆盖已存价格与名称，只挂出参考价", () => {
    const profile = makeProfile({ inputPricePerMillion: 30, outputPricePerMillion: null });
    const state = run(stateFromProfile(profile, OPENAI), {
      type: "selectModel",
      model: makeDiscovered({ id: "gpt-4.1", displayName: "GPT-4.1", inputPriceCny: 14.4 }),
    });
    expect(state.model).toBe("gpt-4.1");
    expect(state.prices.inputPricePerMillion).toBe("30");
    expect(state.prices.outputPricePerMillion).toBe("");
    expect(state.displayName).toBe(profile.displayName);
    expect(state.referencePrices?.inputPricePerMillion).toBe(14.4);

    const adopted = run(state, { type: "useReferencePrice", field: "inputPricePerMillion" });
    expect(adopted.prices.inputPricePerMillion).toBe("14.4");
  });

  it("手填模型 ID 时自动命名跟着走（名称没被改过的话）", () => {
    const state = run(createInitialState("personal"), { type: "choosePreset", preset: OPENAI }, {
      type: "setModelId",
      value: "my-model",
    });
    expect(state.displayName).toBe("OpenAI · my-model");
    expect(state.selectedVision).toBeUndefined();
  });
});

describe("buildCreatePayload", () => {
  it("秒 → 毫秒、Key 去空白、空价格发 null", () => {
    const built = buildCreatePayload(readyCreateState());
    expect(built).toEqual({
      ok: true,
      payload: {
        displayName: "OpenAI · GPT-4o",
        provider: "openai-chat-completions",
        scope: "personal",
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-4o",
        apiKey: "sk-secret",
        isMultimodal: true,
        timeoutMs: 90_000,
        inputPricePerMillion: 18,
        outputPricePerMillion: 72,
        cachedInputPricePerMillion: 9,
        cachedOutputPricePerMillion: null,
      },
    });
  });

  it("负数价格被拒，不产生请求体", () => {
    const built = buildCreatePayload(run(readyCreateState(), { type: "setPrice", field: "outputPricePerMillion", value: "-2" }));
    expect(built.ok).toBe(false);
    if (!built.ok) expect(built.errors.outputPricePerMillion).toBe("价格不能为负数");
  });

  it("缺 Key / 缺模型 / 超时越界都报在各自字段上", () => {
    const built = buildCreatePayload(
      run(createInitialState("personal"), { type: "choosePreset", preset: OPENAI }, { type: "setTimeout", value: "900" }),
    );
    expect(built.ok).toBe(false);
    if (!built.ok) {
      expect(Object.keys(built.errors).sort()).toEqual(["apiKey", "displayName", "model", "timeoutSeconds"]);
    }
  });

  it("不需要 Key 的服务商发占位值", () => {
    const state = run(
      createInitialState("tenant"),
      { type: "choosePreset", preset: OLLAMA },
      { type: "setModelId", value: "qwen2.5vl:7b" },
    );
    const built = buildCreatePayload(state);
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.payload.apiKey).toBe(NO_KEY_PLACEHOLDER);
      expect(built.payload.scope).toBe("tenant");
    }
  });
});

describe("buildUpdatePayload", () => {
  const profile = makeProfile({ inputPricePerMillion: 18, outputPricePerMillion: 72, cachedInputPricePerMillion: 9 });

  it("什么都没改 → 空请求体（Key 留空 = 不改）", () => {
    expect(buildUpdatePayload(stateFromProfile(profile, OPENAI), profile)).toEqual({ ok: true, payload: {} });
  });

  it("只发改动过的字段", () => {
    const state = run(
      stateFromProfile(profile, OPENAI),
      { type: "setDisplayName", value: "改个名" },
      { type: "setTimeout", value: "120" },
      { type: "setProvider", value: "openai-responses" },
      { type: "setApiKey", value: "sk-new" },
    );
    expect(buildUpdatePayload(state, profile)).toEqual({
      ok: true,
      payload: { displayName: "改个名", timeoutMs: 120_000, provider: "openai-responses", apiKey: "sk-new" },
    });
  });

  it("清空价格显式发 null；未改的价格不出现", () => {
    const state = run(stateFromProfile(profile, OPENAI), { type: "setPrice", field: "cachedInputPricePerMillion", value: "" });
    const built = buildUpdatePayload(state, profile);
    expect(built).toEqual({ ok: true, payload: { cachedInputPricePerMillion: null } });
    if (built.ok) expect("inputPricePerMillion" in built.payload).toBe(false);
  });

  it("把价格改回原值不算改动", () => {
    const state = run(
      stateFromProfile(profile, OPENAI),
      { type: "setPrice", field: "inputPricePerMillion", value: "20" },
      { type: "setPrice", field: "inputPricePerMillion", value: "18" },
    );
    expect(buildUpdatePayload(state, profile)).toEqual({ ok: true, payload: {} });
  });

  it("负数价格被拒", () => {
    const state = run(stateFromProfile(profile, OPENAI), { type: "setPrice", field: "inputPricePerMillion", value: "-0.1" });
    const built = buildUpdatePayload(state, profile);
    expect(built.ok).toBe(false);
  });
});
