// @vitest-environment happy-dom
/**
 * `ModelSettingsPage` 整页挂载（docs/rebuild/10c §3.1、09c §9.2 与验收清单）。`@jianti/api-client` 的查询 /
 * mutation hook 换成可控的假实现：查询直接给数据，mutation 走「微任务里调假服务端 → onSuccess/
 * onError/onSettled」，与 TanStack Query 的回调顺序一致。
 *
 * 09c：编辑面板搬进右侧 `Sheet`（portal 到 `document.body`），下拉换成 `@jianti/ui` 的 `Select`，删除
 * 弹窗换成 `@jianti/ui` 的 `ConfirmDialog`（`useConfirm`/`useToast` 需要 `<UiProviders>`，用
 * `createUiMount` 挂载）。「已加密保存」+「立即测试连接」的保存面板已改为关闭 Sheet + Toast「已保存」。
 *
 * 断言：
 * 1. 教师看不到「全校默认模型」控件，新增时也没有「使用范围」；学校管理员两者都有，范围默认本校共享。
 * 2. 新增向导：拉列表 → 选模型 → 参考价预填 → 保存（请求体形状）→ 关闭 Sheet 并 Toast「已保存」。
 * 3. 错误按 `code` 落位：`duplicate_name` 挂在显示名称下，`model_base_url_*` 挂在 Base URL 下并展开高级设置，
 *    测试连接的 `quota_exceeded` 给出明确提示。
 * 4. 编辑：Key 留空时走已存 Key 拉列表；改了 Base URL 又没填 Key 就不发请求；选新模型不覆盖已存价格；
 *    PATCH 只带改动字段。
 * 5. 删除要二次确认，并说明历史用量会保留。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { MemoryRouter } from "react-router";

import {
  cancelIn,
  clickEl,
  confirmIn,
  createUiMount,
  dialogByTitle,
  findSelect,
  flushMotion,
  pickOption,
  queryDialog,
  readOptions,
  typeValue,
  type UiMounted,
} from "@jianti/ui/test-utils";
import { ApiError, type ModelProfile } from "@jianti/api-client";

import { buttonByText } from "../shared/domTestUtils";
import { ModelSettingsPage } from "./ModelSettingsPage";
import { makeDiscovered, makeDiscovery, makeProfile, PRESETS } from "./testFixtures";

const h = vi.hoisted(() => ({
  role: "teacher" as string | null,
  profiles: { items: [] as unknown[], defaultProfileId: null as string | null },
  presets: { items: [] as unknown[], usdToCnyRate: 7.2, catalogFetchedAt: "2026-09-20T00:00:00Z" as string | null },
  api: {
    create: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
    setDefault: vi.fn(),
    test: vi.fn(),
    discover: vi.fn(),
    discoverStored: vi.fn(),
  },
}));

vi.mock("@jianti/api-client", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("@jianti/api-client");
  interface Options {
    onSuccess?: (data: unknown) => void;
    onError?: (error: unknown) => void;
    onSettled?: () => void;
  }
  const mutation = (call: (variables: unknown) => unknown) => () => ({
    isPending: false,
    mutate: (variables: unknown, options?: Options) => {
      void Promise.resolve()
        .then(() => call(variables))
        .then(
          (data) => options?.onSuccess?.(data),
          (error) => options?.onError?.(error),
        )
        .finally(() => options?.onSettled?.());
    },
  });
  return {
    ...actual,
    useActiveTenantRole: () => h.role,
    useModelProfiles: () => ({ data: h.profiles, isLoading: false, isError: false, refetch: () => Promise.resolve() }),
    useModelPresets: () => ({ data: h.presets, isLoading: false, isError: false }),
    useCreateModelProfile: mutation((variables) => h.api.create(variables)),
    useUpdateModelProfile: mutation((variables) => h.api.update(variables)),
    useDeleteModelProfile: mutation((variables) => h.api.remove(variables)),
    useSetDefaultModelProfile: mutation((variables) => h.api.setDefault(variables)),
    useTestModelProfile: mutation((variables) => h.api.test(variables)),
    useDiscoverModels: mutation((variables) => h.api.discover(variables)),
    useDiscoverStoredModels: mutation((variables) => h.api.discoverStored(variables)),
  };
});

let mounted: UiMounted;

beforeEach(() => {
  mounted = createUiMount();
  h.role = "teacher";
  h.profiles = { items: [], defaultProfileId: null };
  h.presets = { items: [...PRESETS], usdToCnyRate: 7.2, catalogFetchedAt: "2026-09-20T00:00:00Z" };
  for (const fn of Object.values(h.api)) fn.mockReset();
});

afterEach(async () => {
  await mounted.unmount();
});

function withProfiles(items: ModelProfile[], defaultProfileId: string | null = null) {
  h.profiles = { items, defaultProfileId };
}

async function renderPage() {
  await mounted.render(createElement(MemoryRouter, null, createElement(ModelSettingsPage)));
}

// 编辑面板搬进 Sheet（portal 到 document.body），页面本体也在 document 下——统一查全文档。
const $ = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const bodyText = () => document.body.textContent ?? "";
const toastText = () => document.querySelector(".ui-toast-text")?.textContent ?? null;

function fieldError(inputName: string): string | null {
  return $(`[name="${inputName}"]`)?.closest("label")?.querySelector(".field-error")?.textContent ?? null;
}

async function pickPreset(id: string) {
  await clickEl($(`[data-preset-id="${id}"]`));
}

async function submit() {
  await clickEl($('button[type="submit"]'));
  await flushMotion();
}

describe("页头", () => {
  it("用共用 PageHeader：图标块 + 标题 + 说明摘要，操作按钮在右侧，没有「设置 /」面包屑", async () => {
    await renderPage();
    const header = $(".ui-page-header")!;
    expect(header.querySelector("h1")?.textContent).toBe("模型配置");
    expect(header.querySelector(".ui-page-tile svg")).not.toBeNull();
    expect(header.querySelector(".ui-page-summary")?.textContent).toContain("API Key 加密保存");
    expect(header.querySelector(".ui-page-actions")?.textContent).toContain("添加模型");
    expect(document.querySelector(".eyebrow")).toBeNull();
  });
});

describe("按角色显示", () => {
  it("教师：没有全校默认控件，新增时也没有「使用范围」", async () => {
    await renderPage();

    expect(() => findSelect("全校默认模型")).toThrow();
    expect($('a[href="/settings/usage"]')?.textContent).toContain("查看用量");

    // 没有任何配置时直接展开新增向导。
    await pickPreset("openai");
    expect($('input[name="apiKey"]')).not.toBeNull();
    expect($('input[name="scope"]')).toBeNull();
  });

  it("学校管理员：有全校默认控件，新增时可选范围且默认本校共享", async () => {
    h.role = "school_admin";
    withProfiles([makeProfile({ id: "t-1", displayName: "本校 GPT", scope: "tenant" })], "t-1");
    h.api.setDefault.mockResolvedValue(null);
    await renderPage();

    const defaultTrigger = findSelect("全校默认模型");
    expect(defaultTrigger.querySelector(".ui-select-value")?.textContent).toBe("本校 GPT（本校共享）");

    await clickEl(buttonByText(document.body, "添加模型"));
    await pickPreset("openai");
    expect($<HTMLInputElement>('input[name="scope"]')?.value).toBe("tenant");
    expect(await readOptions("使用范围")).toEqual(["本校共享（全校教师可用）", "仅我自己"]);

    await pickOption(findSelect("全校默认模型"), "不指定");
    await flushMotion();
    expect(h.api.setDefault).toHaveBeenCalledWith(null);
    expect(bodyText()).toContain("已取消全校默认模型");
  });
});

describe("模板", () => {
  it("按国内 / 海外 / 本机 / 其他分组，带看图模型数与获取 Key 的外链", async () => {
    await renderPage();
    const groups = [...document.querySelectorAll(".model-template-group h4")].map((node) => node.textContent);
    expect(groups).toEqual(["国内", "海外", "本机", "其他"]);

    const openai = $('[data-preset-id="openai"]')?.closest("li");
    expect(openai?.textContent).toContain("12 个看图模型");
    const link = openai?.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://platform.openai.com/api-keys");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toBe("noreferrer");
    expect(bodyText()).toContain("模型目录：models.dev（MIT），数据截至 2026-09-20");
  });

  it("本机 Ollama 不需要 Key；自定义模板展开高级设置让老师填 Base URL", async () => {
    await renderPage();
    await pickPreset("ollama");
    expect($('input[name="apiKey"]')).toBeNull();
    expect(bodyText()).toContain("本机服务不需要 API Key");

    await clickEl(buttonByText(document.body, "更换"));
    await pickPreset("custom");
    expect($<HTMLInputElement>('input[name="baseUrl"]')?.value).toBe("");
    expect($<HTMLDetailsElement>("details.model-advanced")?.open).toBe(true);
  });
});

describe("新增向导", () => {
  it("拉列表 → 选模型 → 参考价预填 → 保存后关闭 Sheet 并提示已保存", async () => {
    h.api.discover.mockResolvedValue(
      makeDiscovery([makeDiscovered(), makeDiscovered({ id: "gpt-3.5-turbo", displayName: null, vision: false })]),
    );
    h.api.create.mockResolvedValue(makeProfile({ id: "new-1", displayName: "OpenAI · GPT-4o" }));
    await renderPage();

    await pickPreset("openai");
    await typeValue($('input[name="apiKey"]'), "sk-test");
    await clickEl(buttonByText(document.body, "获取模型列表"));
    await flushMotion();
    expect(h.api.discover).toHaveBeenCalledWith({
      presetId: "openai",
      provider: "openai-chat-completions",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
    });
    // 默认只显示支持看图的。
    expect($('[data-model-id="gpt-3.5-turbo"]')).toBeNull();

    await clickEl($('[data-model-id="gpt-4o"]'));
    expect($<HTMLInputElement>('input[name="displayName"]')?.value).toBe("OpenAI · GPT-4o");
    expect($<HTMLInputElement>('input[name="inputPricePerMillion"]')?.value).toBe("18");
    expect($<HTMLInputElement>('input[name="cachedInputPricePerMillion"]')?.value).toBe("9");
    expect($<HTMLInputElement>('input[name="isMultimodal"]')?.checked).toBe(true);
    expect(bodyText()).toContain("参考价（按 1 美元≈¥7.2 折算，可修改）");

    await submit();
    expect(h.api.create).toHaveBeenCalledWith({
      displayName: "OpenAI · GPT-4o",
      provider: "openai-chat-completions",
      scope: "personal",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o",
      apiKey: "sk-test",
      isMultimodal: true,
      timeoutMs: 90_000,
      inputPricePerMillion: 18,
      outputPricePerMillion: 72,
      cachedInputPricePerMillion: 9,
      cachedOutputPricePerMillion: null,
    });
    // Sheet 关闭，Toast 报「已保存」——老师回到卡片列表自己「测试连接」。
    expect(queryDialog("添加模型")).toBeNull();
    expect(toastText()).toBe("已保存");
  });

  it("没填 Key 就拉列表：提示在 Key 字段下，不发请求", async () => {
    await renderPage();
    await pickPreset("openai");
    await clickEl(buttonByText(document.body, "获取模型列表"));
    expect(h.api.discover).not.toHaveBeenCalled();
    expect(fieldError("apiKey")).toBe("请先填写 API Key");
  });

  it("duplicate_name：错误挂在显示名称下", async () => {
    h.api.create.mockRejectedValue(new ApiError("duplicate_name", 409, "已有同名的模型配置，换一个名称", {}));
    await renderPage();
    await pickPreset("openai");
    await typeValue($('input[name="apiKey"]'), "sk-test");
    await typeValue($('input[name="model"]'), "gpt-4o");
    await typeValue($('input[name="displayName"]'), "我的模型");
    await submit();

    expect(h.api.create).toHaveBeenCalledOnce();
    expect(fieldError("displayName")).toBe("已有同名的模型配置，换一个名称");
    expect($('input[name="displayName"]')?.getAttribute("aria-invalid")).toBe("true");
    expect($(".model-wizard > .form-error")).toBeNull();
  });

  it("model_base_url_private_network：错误挂在 Base URL 下并展开高级设置", async () => {
    h.api.create.mockRejectedValue(new ApiError("model_base_url_private_network", 422, "x", {}));
    await renderPage();
    await pickPreset("openai");
    await typeValue($('input[name="apiKey"]'), "sk-test");
    await typeValue($('input[name="model"]'), "gpt-4o");
    await submit();

    expect(fieldError("baseUrl")).toBe("不能使用内网地址作为 Base URL");
    expect($<HTMLDetailsElement>("details.model-advanced")?.open).toBe(true);
  });

  it("未知错误码兜底显示 code 与服务端说明", async () => {
    h.api.create.mockRejectedValue(new ApiError("brand_new_error", 500, "服务端说明", {}));
    await renderPage();
    await pickPreset("openai");
    await typeValue($('input[name="apiKey"]'), "sk-test");
    await typeValue($('input[name="model"]'), "gpt-4o");
    await submit();

    expect($(".model-wizard > .form-error")?.textContent).toBe("操作失败（brand_new_error）：服务端说明");
  });

  it("负数价格在本地被拒，不发请求", async () => {
    await renderPage();
    await pickPreset("openai");
    await typeValue($('input[name="apiKey"]'), "sk-test");
    await typeValue($('input[name="model"]'), "gpt-4o");
    await typeValue($('input[name="outputPricePerMillion"]'), "-1");
    await submit();

    expect(h.api.create).not.toHaveBeenCalled();
    expect($('[name="outputPricePerMillion"]')?.closest(".price-field")?.querySelector(".field-error")?.textContent).toBe(
      "价格不能为负数",
    );
  });
});

describe("关闭前的未保存确认", () => {
  async function closeSheet() {
    await clickEl($('button[aria-label="关闭"]'));
    await flushMotion();
  }

  it("有未保存改动时关闭先问；取消确认框留在原地，改动还在", async () => {
    await renderPage();
    await pickPreset("openai");
    await typeValue($('input[name="apiKey"]'), "sk-test");

    await closeSheet();
    expect(dialogByTitle("放弃未保存的修改？")).not.toBeNull();

    await cancelIn("放弃未保存的修改？");
    expect(queryDialog("放弃未保存的修改？")).toBeNull();
    expect(queryDialog("添加模型")).not.toBeNull();
    expect($<HTMLInputElement>('input[name="apiKey"]')?.value).toBe("sk-test");
  });

  it("确认放弃后关闭 Sheet", async () => {
    await renderPage();
    await pickPreset("openai");
    await typeValue($('input[name="apiKey"]'), "sk-test");

    await closeSheet();
    await confirmIn("放弃未保存的修改？");
    expect(queryDialog("放弃未保存的修改？")).toBeNull();
    expect(queryDialog("添加模型")).toBeNull();
  });

  it("没有改动时关闭直接退出，不弹确认", async () => {
    withProfiles([makeProfile({ id: "p-1", displayName: "我的 GPT" })]);
    await renderPage();
    await clickEl(buttonByText($('[data-profile-id="p-1"]')!, "编辑"));
    expect(queryDialog("编辑模型")).not.toBeNull();

    await closeSheet();
    expect(queryDialog("放弃未保存的修改？")).toBeNull();
    expect(queryDialog("编辑模型")).toBeNull();
  });
});

describe("编辑", () => {
  const saved = makeProfile({ id: "p-1", displayName: "我的 GPT", inputPricePerMillion: 30 });

  async function openEditor() {
    withProfiles([saved]);
    await renderPage();
    await clickEl(buttonByText($('[data-profile-id="p-1"]')!, "编辑"));
  }

  it("预填已存值；Key 留空时用已存 Key 拉列表；选新模型不覆盖价格；只发改动字段", async () => {
    h.api.discoverStored.mockResolvedValue(
      makeDiscovery([makeDiscovered({ id: "gpt-4.1", displayName: "GPT-4.1", inputPriceCny: 14.4 })]),
    );
    h.api.update.mockResolvedValue({ ...saved, model: "gpt-4.1" });
    await openEditor();

    expect($<HTMLInputElement>('input[name="displayName"]')?.value).toBe("我的 GPT");
    expect($<HTMLInputElement>('input[name="apiKey"]')?.placeholder).toContain("sk-****abcd");
    expect(bodyText()).toContain("留空则保持原密钥");

    await clickEl(buttonByText(document.body, "获取模型列表"));
    await flushMotion();
    expect(h.api.discoverStored).toHaveBeenCalledWith("p-1");
    expect(h.api.discover).not.toHaveBeenCalled();

    await clickEl($('[data-model-id="gpt-4.1"]'));
    expect($<HTMLInputElement>('input[name="inputPricePerMillion"]')?.value).toBe("30");
    const inputField = $('[name="inputPricePerMillion"]')?.closest(".price-field");
    expect(inputField?.textContent).toContain("参考价 ¥14.4");
    expect(buttonByText(inputField!, "使用参考价")).toBeDefined();

    await submit();
    expect(h.api.update).toHaveBeenCalledWith({ id: "p-1", body: { model: "gpt-4.1" } });
    expect(queryDialog("编辑模型")).toBeNull();
    expect(toastText()).toBe("已保存");
  });

  it("填了新 Key 就用表单里的 Key 拉列表", async () => {
    h.api.discover.mockResolvedValue(makeDiscovery([]));
    await openEditor();
    await typeValue($('input[name="apiKey"]'), "sk-new");
    await clickEl(buttonByText(document.body, "获取模型列表"));
    await flushMotion();
    expect(h.api.discover).toHaveBeenCalledWith({
      presetId: "openai",
      provider: "openai-chat-completions",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-new",
    });
    expect(h.api.discoverStored).not.toHaveBeenCalled();
  });

  it("改了 Base URL 却没填 Key：不发请求，提示先填 Key 或先保存", async () => {
    await openEditor();
    await typeValue($('input[name="baseUrl"]'), "https://other.example.com/v1");
    await clickEl(buttonByText(document.body, "获取模型列表"));
    await flushMotion();
    expect(h.api.discoverStored).not.toHaveBeenCalled();
    expect(h.api.discover).not.toHaveBeenCalled();
    expect(bodyText()).toContain("你改了 Base URL");
  });

  it("清空价格发显式 null", async () => {
    h.api.update.mockResolvedValue(saved);
    await openEditor();
    await typeValue($('input[name="inputPricePerMillion"]'), "");
    await submit();
    expect(h.api.update).toHaveBeenCalledWith({ id: "p-1", body: { inputPricePerMillion: null } });
  });

  it("没有改动时不发请求", async () => {
    await openEditor();
    await submit();
    expect(h.api.update).not.toHaveBeenCalled();
    expect(bodyText()).toContain("没有需要保存的修改");
  });
});

describe("卡片操作", () => {
  it("删除要二次确认，并说明历史用量会保留", async () => {
    withProfiles([makeProfile({ id: "p-1", displayName: "我的 GPT" })]);
    h.api.remove.mockResolvedValue(undefined);
    await renderPage();

    await clickEl($('button[aria-label="删除 我的 GPT"]'));
    const dialog = dialogByTitle("删除这个模型配置？");
    expect(dialog.textContent).toContain("历史用量会保留");
    expect(h.api.remove).not.toHaveBeenCalled();

    await confirmIn("删除这个模型配置？");
    expect(h.api.remove).toHaveBeenCalledWith("p-1");
    expect(queryDialog("删除这个模型配置？")).toBeNull();
    expect(bodyText()).toContain("已删除「我的 GPT」，历史用量会保留。");
  });

  it("停用 / 启用走 PATCH enabled", async () => {
    const profile = makeProfile({ id: "p-1", displayName: "我的 GPT" });
    withProfiles([profile]);
    h.api.update.mockResolvedValue({ ...profile, enabled: false });
    await renderPage();

    await clickEl(buttonByText($('[data-profile-id="p-1"]')!, "停用"));
    await flushMotion();
    expect(h.api.update).toHaveBeenCalledWith({ id: "p-1", body: { enabled: false } });
    expect(bodyText()).toContain("已停用「我的 GPT」");
  });

  it("测试连接撞上额度：quota_exceeded 给出明确提示", async () => {
    withProfiles([makeProfile({ id: "p-1" })]);
    h.api.test.mockRejectedValue(new ApiError("quota_exceeded", 429, "x", {}));
    await renderPage();

    await clickEl(buttonByText($('[data-profile-id="p-1"]')!, "测试连接"));
    await flushMotion();
    expect(h.api.test).toHaveBeenCalledWith("p-1");
    expect($('[data-profile-id="p-1"] .model-card-feedback')?.textContent).toBe(
      "本校平台模型额度已用尽，请联系学校管理员或平台运营",
    );
  });

  it("平台配置对教师只读", async () => {
    withProfiles([makeProfile({ id: "plat", scope: "platform", canManage: false, displayName: "平台模型" })]);
    await renderPage();
    const card = $('[data-profile-id="plat"]');
    expect(card?.querySelectorAll("button")).toHaveLength(0);
    expect(card?.textContent).toContain("平台提供");
  });
});
