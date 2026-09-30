// @vitest-environment happy-dom
/**
 * `ModelPicker`：看图筛选的语义（只藏 `vision === false`，`null` 照常显示并标「未确认看图」）、
 * 始终可手填模型 ID、拉取失败时按 `warningCode` 给出原因、渲染上限 200 条。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, useState } from "react";

import { clickEl as click, createUiMount, typeValue as typeInto, type UiMounted } from "../test-utils";
import { ModelPicker, type PickerDiscovery, type PickerModel } from "./ModelPicker";

interface TestModel extends PickerModel {
  source?: "live" | "catalog";
}

function makeDiscovered(over: Partial<TestModel> = {}): TestModel {
  return {
    id: "gpt-4o",
    displayName: "GPT-4o",
    vision: true,
    reasoning: false,
    contextWindow: 128_000,
    inputPriceCny: 18,
    outputPriceCny: 72,
    ...over,
  };
}

function makeDiscovery(items: TestModel[], over: Partial<PickerDiscovery<TestModel>> = {}): PickerDiscovery<TestModel> {
  return { listed: true, warningCode: null, items, ...over };
}

function buttonByText(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return [...root.querySelectorAll("button")].find((button) => button.textContent?.includes(text));
}

let mounted: UiMounted;

beforeEach(() => {
  mounted = createUiMount({ providers: false });
});

afterEach(async () => {
  await mounted.unmount();
});

function Harness({
  result,
  onSelect,
  onModelIdChange,
}: {
  result: PickerDiscovery<TestModel> | null;
  onSelect: (model: TestModel) => void;
  onModelIdChange: (value: string) => void;
}) {
  const [modelId, setModelId] = useState("");
  return createElement(ModelPicker, {
    result,
    modelId,
    onSelect: (model) => {
      setModelId(model.id);
      onSelect(model);
    },
    onModelIdChange: (value) => {
      setModelId(value);
      onModelIdChange(value);
    },
  });
}

async function renderPicker(result: PickerDiscovery<TestModel> | null) {
  const onSelect = vi.fn();
  const onModelIdChange = vi.fn();
  await mounted.render(createElement(Harness, { result, onSelect, onModelIdChange }));
  return { onSelect, onModelIdChange };
}

function listedIds(): string[] {
  return [...mounted.container.querySelectorAll<HTMLButtonElement>(".model-picker-item")].map(
    (button) => button.dataset.modelId ?? "",
  );
}

const MIXED = makeDiscovery([
  makeDiscovered({ id: "gpt-4o", displayName: "GPT-4o", vision: true }),
  makeDiscovered({ id: "o3-mini", displayName: "o3 mini", vision: false, reasoning: true }),
  makeDiscovered({ id: "brand-new", displayName: null, vision: null, contextWindow: 131_072 }),
]);

describe("看图筛选", () => {
  it("默认勾选：只藏明确不支持看图的，未确认的照常显示并标注", async () => {
    await renderPicker(MIXED);

    const checkbox = mounted.container.querySelector<HTMLInputElement>('input[name="visionOnly"]');
    expect(checkbox?.checked).toBe(true);
    expect(listedIds()).toEqual(["gpt-4o", "brand-new"]);
    expect(mounted.container.textContent).toContain("显示 2 / 共 3");

    const unknown = mounted.container.querySelector('[data-model-id="brand-new"]');
    expect(unknown?.textContent).toContain("未确认看图");
    expect(unknown?.textContent).toContain("上下文 128K");
    expect(mounted.container.querySelector('[data-model-id="gpt-4o"]')?.textContent).toContain("看图");
  });

  it("取消勾选后全部显示", async () => {
    await renderPicker(MIXED);
    await click(mounted.container.querySelector('input[name="visionOnly"]'));

    expect(listedIds()).toEqual(["gpt-4o", "o3-mini", "brand-new"]);
    expect(mounted.container.textContent).toContain("显示 3 / 共 3");
    const o3 = mounted.container.querySelector('[data-model-id="o3-mini"]');
    expect(o3?.textContent).toContain("不支持看图");
    expect(o3?.textContent).toContain("推理");
  });

  it("搜索同时匹配 ID 与显示名", async () => {
    await renderPicker(MIXED);
    await typeInto(mounted.container.querySelector('input[type="search"]'), "GPT");
    expect(listedIds()).toEqual(["gpt-4o"]);
    await typeInto(mounted.container.querySelector('input[type="search"]'), "brand");
    expect(listedIds()).toEqual(["brand-new"]);
    await typeInto(mounted.container.querySelector('input[type="search"]'), "zzz");
    expect(listedIds()).toEqual([]);
    expect(mounted.container.textContent).toContain("没有符合条件的模型");
  });
});

describe("选择与手填", () => {
  it("点列表项回调所选模型，并标记为已选", async () => {
    const { onSelect } = await renderPicker(MIXED);
    await click(mounted.container.querySelector('[data-model-id="gpt-4o"]'));

    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "gpt-4o" }));
    expect(mounted.container.querySelector('[data-model-id="gpt-4o"]')?.getAttribute("aria-pressed")).toBe("true");
  });

  it("还没拉列表时也能手填模型 ID", async () => {
    const { onModelIdChange } = await renderPicker(null);
    expect(mounted.container.querySelector(".model-picker-list")).toBeNull();

    await typeInto(mounted.container.querySelector('input[name="model"]'), "my-private-model");
    expect(onModelIdChange).toHaveBeenLastCalledWith("my-private-model");
  });

  it("有列表时手填框依旧在", async () => {
    await renderPicker(MIXED);
    expect(mounted.container.querySelector('input[name="model"]')).not.toBeNull();
  });
});

describe("拉取失败的提示", () => {
  it("按 warningCode 说明原因，并说明下面是目录建议", async () => {
    await renderPicker(
      makeDiscovery([makeDiscovered({ source: "catalog" })], { listed: false, warningCode: "list_auth_failed" }),
    );
    const warning = mounted.container.querySelector(".model-discovery-warning");
    expect(warning?.textContent).toContain("服务商拒绝了这个 API Key，请检查是否填对、是否已开通");
    expect(warning?.textContent).toContain("下面是模型目录里的常用模型建议");
    expect(listedIds()).toEqual(["gpt-4o"]);
  });

  it("模板不支持拉列表、且没有建议时，引导手填", async () => {
    await renderPicker(makeDiscovery([], { listed: false, warningCode: "list_not_supported_by_preset" }));
    const warning = mounted.container.querySelector(".model-discovery-warning");
    expect(warning?.textContent).toContain("该服务商不提供模型列表接口");
    expect(warning?.textContent).toContain("可以直接在下方手填模型 ID");
    expect(mounted.container.querySelector('input[name="model"]')).not.toBeNull();
  });

  it("拉取成功时不显示警告", async () => {
    await renderPicker(MIXED);
    expect(mounted.container.querySelector(".model-discovery-warning")).toBeNull();
    expect(mounted.container.textContent).toContain("已从服务商拉取 3 个模型");
  });
});

describe("渲染上限", () => {
  it("最多渲染 200 条，其余提示缩小范围", async () => {
    const many = Array.from({ length: 250 }, (_, index) => makeDiscovered({ id: `model-${index}`, displayName: null }));
    await renderPicker(makeDiscovery(many));

    expect(listedIds()).toHaveLength(200);
    expect(mounted.container.textContent).toContain("显示 250 / 共 250");
    expect(mounted.container.textContent).toContain("还有 50 个模型没有显示");
    expect(buttonByText(mounted.container, "model-249")).toBeUndefined();
  });
});
