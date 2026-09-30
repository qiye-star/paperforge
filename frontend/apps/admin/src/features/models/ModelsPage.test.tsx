// @vitest-environment happy-dom
/**
 * `/models` 运营端模型池整页挂载。`@jianti/api-client` 的查询 / mutation hook 换成可控的假实现
 * （同教师端 `ModelSettingsPage.test`）。
 *
 * 断言：卡片上的默认徽标 / 开关 / 最近测试状态；设为默认与启停的请求；测试连接的反馈（失败琥珀不朱红）；
 * 删除二次确认；编辑器的 API Key 掩码占位与「留空不带 apiKey」、价格清空发 null；新增向导的请求体。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";

import { clickEl, confirmIn, createUiMount, dialogByTitle, flushMotion, typeValue, type UiMounted } from "@jianti/ui/test-utils";
import { ApiError, type ModelProfile } from "@jianti/api-client";

import ModelsPage from "./ModelsPage";
import { makeDiscovered, makeDiscovery, makeProfile, PRESETS } from "./testFixtures";

const h = vi.hoisted(() => ({
  profiles: { items: [] as unknown[] },
  presets: { items: [] as unknown[], usdToCnyRate: 7.2, catalogFetchedAt: "2026-09-20T00:00:00Z" as string | null },
  api: {
    create: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
    setDefault: vi.fn(),
    test: vi.fn(),
    discover: vi.fn(),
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
    usePlatformModelProfiles: () => ({ data: h.profiles, isLoading: false, isError: false, refetch: () => Promise.resolve() }),
    usePlatformModelPresets: () => ({ data: h.presets, isLoading: false, isError: false }),
    useCreatePlatformModelProfile: mutation((variables) => h.api.create(variables)),
    useUpdatePlatformModelProfile: mutation((variables) => h.api.update(variables)),
    useDeletePlatformModelProfile: mutation((variables) => h.api.remove(variables)),
    useSetDefaultPlatformModelProfile: mutation((variables) => h.api.setDefault(variables)),
    useTestPlatformModelProfile: mutation((variables) => h.api.test(variables)),
    useDiscoverPlatformModels: mutation((variables) => h.api.discover(variables)),
  };
});

let mounted: UiMounted;

beforeEach(() => {
  mounted = createUiMount();
  h.profiles = { items: [] };
  h.presets = { items: [...PRESETS], usdToCnyRate: 7.2, catalogFetchedAt: "2026-09-20T00:00:00Z" };
  for (const fn of Object.values(h.api)) fn.mockReset();
});

afterEach(async () => {
  await mounted.unmount();
});

const withProfiles = (items: ModelProfile[]) => {
  h.profiles = { items };
};
const renderPage = () => mounted.render(createElement(ModelsPage));

const $ = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const bodyText = () => document.body.textContent ?? "";
const buttonByText = (text: string, root: ParentNode = document.body) =>
  [...root.querySelectorAll("button")].find((node) => node.textContent?.includes(text));
const card = (id: string) => $(`[data-profile-id="${id}"]`)!;

const GPT = makeProfile({ id: "p-1", displayName: "平台 GPT", isDefault: true });
const QWEN = makeProfile({ id: "p-2", displayName: "平台千问", model: "qwen-vl-max", isDefault: false, presetId: null });

describe("卡片", () => {
  it("默认徽标、启用开关、价格摘要、Key 掩码与最近测试状态", async () => {
    withProfiles([
      GPT,
      makeProfile({ ...QWEN, enabled: false, lastTestedAt: "2026-09-29T02:00:00Z", lastTestStatus: "failed", lastTestMessage: "401 无权限" }),
    ]);
    await renderPage();

    expect(card("p-1").querySelector(".pool-default-pill")?.textContent).toBe("默认");
    expect(card("p-2").querySelector(".pool-default-pill")).toBeNull();
    expect(card("p-1").querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
    expect(card("p-2").querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
    expect(card("p-1").textContent).toContain("Key sk-****abcd");
    expect(card("p-1").textContent).toContain("输入 ¥18/1M");
    expect(card("p-1").textContent).toContain("缓存输入 按输入价");
    expect(card("p-1").textContent).toContain("尚未测试");
    expect(card("p-2").textContent).toContain("连接异常");
    // 失败提示用琥珀（notice），不是朱红（attention）。
    expect(card("p-2").querySelector(".pool-feedback.attention-soft")?.textContent).toContain("401 无权限");
  });

  it("空池给引导；没有默认徽标", async () => {
    await renderPage();
    expect(bodyText()).toContain("平台模型池还是空的");
  });
});

describe("设为默认与启停", () => {
  it("默认那张没有「设为默认」；点别的卡的按钮发 PUT default 并提示", async () => {
    withProfiles([GPT, QWEN]);
    h.api.setDefault.mockResolvedValue({ ...QWEN, isDefault: true });
    await renderPage();

    expect(buttonByText("设为默认", card("p-1"))).toBeUndefined();
    await clickEl(buttonByText("设为默认", card("p-2")));
    await flushMotion();
    expect(h.api.setDefault).toHaveBeenCalledWith("p-2");
    expect(bodyText()).toContain("已将「平台千问」设为默认模型");
  });

  it("停用的配置不能设为默认、不能测试", async () => {
    withProfiles([GPT, { ...QWEN, enabled: false }]);
    await renderPage();
    expect((buttonByText("设为默认", card("p-2")) as HTMLButtonElement).disabled).toBe(true);
    expect((buttonByText("测试连接", card("p-2")) as HTMLButtonElement).disabled).toBe(true);
  });

  it("开关只发 enabled，按当前状态取反", async () => {
    withProfiles([GPT]);
    h.api.update.mockResolvedValue({ ...GPT, enabled: false });
    await renderPage();
    await clickEl(card("p-1").querySelector('[role="switch"]'));
    await flushMotion();
    expect(h.api.update).toHaveBeenCalledWith({ id: "p-1", body: { enabled: false } });
    expect(bodyText()).toContain("已停用「平台 GPT」");
  });

  it("设为默认失败按错误码提示", async () => {
    withProfiles([GPT, QWEN]);
    h.api.setDefault.mockRejectedValue(new ApiError("model_profile_disabled", 409, "x", {}));
    await renderPage();
    await clickEl(buttonByText("设为默认", card("p-2")));
    await flushMotion();
    expect($('[role="alert"]')?.textContent).toContain("这条模型配置已停用");
  });
});

describe("测试连接", () => {
  it("成功与失败的反馈；失败是琥珀提示", async () => {
    withProfiles([GPT, QWEN]);
    h.api.test.mockResolvedValueOnce({ ok: true, message: "识图正常" }).mockResolvedValueOnce({ ok: false, message: "超时" });
    await renderPage();

    await clickEl(buttonByText("测试连接", card("p-1")));
    await flushMotion();
    expect(card("p-1").querySelector(".pool-feedback.ok")?.textContent).toContain("连接成功：识图正常");

    await clickEl(buttonByText("测试连接", card("p-2")));
    await flushMotion();
    expect(card("p-2").querySelector(".pool-feedback.attention-soft")?.textContent).toContain("连接失败：超时");
    expect(h.api.test).toHaveBeenCalledWith("p-2");
  });
});

describe("删除", () => {
  it("二次确认，并说明历史用量会保留", async () => {
    withProfiles([GPT, QWEN]);
    h.api.remove.mockResolvedValue(undefined);
    await renderPage();

    await clickEl(card("p-2").querySelector('button[aria-label="删除 平台千问"]'));
    await flushMotion();
    expect(dialogByTitle("删除这个平台模型").textContent).toContain("历史用量会保留");
    expect(h.api.remove).not.toHaveBeenCalled();

    await confirmIn("删除这个平台模型");
    expect(h.api.remove).toHaveBeenCalledWith("p-2");
    expect(bodyText()).toContain("已删除「平台千问」");
  });
});

describe("编辑器", () => {
  async function openEditor(profile: ModelProfile) {
    withProfiles([profile]);
    await renderPage();
    await clickEl(buttonByText("编辑", card(profile.id)));
    await flushMotion();
  }

  it("API Key 输入框以「当前 掩码」为占位、值为空；不改 Key 保存时 PATCH 不带 apiKey", async () => {
    h.api.update.mockResolvedValue({ ...GPT, displayName: "新名字" });
    await openEditor(GPT);

    const key = $<HTMLInputElement>('input[name="apiKey"]')!;
    expect(key.value).toBe("");
    expect(key.placeholder).toBe("当前 sk-****abcd");
    expect(document.body.innerHTML).not.toContain('value="sk-****abcd"');

    await typeValue($('input[name="displayName"]'), "新名字");
    await clickEl($('button[type="submit"]'));
    await flushMotion();

    expect(h.api.update).toHaveBeenCalledTimes(1);
    const call = h.api.update.mock.calls[0]![0] as { id: string; body: Record<string, unknown> };
    expect(call.id).toBe("p-1");
    expect(call.body).toEqual({ displayName: "新名字" });
    expect(Object.keys(call.body)).not.toContain("apiKey");
    expect(bodyText()).toContain("已保存");
  });

  it("填了新 Key 才带 apiKey", async () => {
    h.api.update.mockResolvedValue(GPT);
    await openEditor(GPT);
    await typeValue($('input[name="apiKey"]'), "sk-brand-new");
    await clickEl($('button[type="submit"]'));
    await flushMotion();
    expect(h.api.update).toHaveBeenCalledWith({ id: "p-1", body: { apiKey: "sk-brand-new" } });
  });

  it("清空价格框发 null；没有任何修改时提示而不发请求", async () => {
    h.api.update.mockResolvedValue(GPT);
    await openEditor(GPT);

    await clickEl($('button[type="submit"]'));
    expect(h.api.update).not.toHaveBeenCalled();
    expect(bodyText()).toContain("没有需要保存的修改");

    await typeValue($('input[name="inputPricePerMillion"]'), "");
    await clickEl($('button[type="submit"]'));
    await flushMotion();
    expect(h.api.update).toHaveBeenCalledWith({ id: "p-1", body: { inputPricePerMillion: null } });
  });

  it("没填新 Key 时获取模型列表走已存 Key（只带 profileId）；改了地址又没填 Key 就不发请求", async () => {
    h.api.discover.mockResolvedValue(makeDiscovery([makeDiscovered()]));
    await openEditor(GPT);

    await clickEl(buttonByText("获取模型列表", $("#platform-model-editor")!));
    await flushMotion();
    expect(h.api.discover).toHaveBeenCalledWith({ profileId: "p-1" });

    h.api.discover.mockClear();
    await typeValue($('input[name="baseUrl"]'), "https://other.example.com/v1");
    await clickEl(buttonByText("获取模型列表", $("#platform-model-editor")!));
    await flushMotion();
    expect(h.api.discover).not.toHaveBeenCalled();
    expect(bodyText()).toContain("你改了 Base URL");
  });

  it("重名挂在显示名称字段下", async () => {
    h.api.update.mockRejectedValue(new ApiError("duplicate_name", 409, "x", {}));
    await openEditor(GPT);
    await typeValue($('input[name="displayName"]'), "平台千问");
    await clickEl($('button[type="submit"]'));
    await flushMotion();
    const error = $('input[name="displayName"]')?.closest("label")?.querySelector(".field-error");
    expect(error?.textContent).toContain("平台池里已有同名的配置");
  });
});

describe("新增向导", () => {
  it("选模板 → 填 Key → 拉列表 → 选模型（参考价预填）→ 保存；请求体没有 scope", async () => {
    h.api.discover.mockResolvedValue(makeDiscovery([makeDiscovered()]));
    h.api.create.mockResolvedValue(makeProfile({ id: "new" }));
    await renderPage();

    await clickEl(buttonByText("添加模型", $(".ui-page-header")!));
    await flushMotion();
    await clickEl($('[data-preset-id="openai"]'));
    await typeValue($('input[name="apiKey"]'), "sk-secret");
    await clickEl(buttonByText("获取模型列表", $("#platform-model-editor")!));
    await flushMotion();
    expect(h.api.discover).toHaveBeenCalledWith({
      presetId: "openai",
      provider: "openai-chat-completions",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-secret",
    });

    await clickEl($('[data-model-id="gpt-4o"]'));
    expect($<HTMLInputElement>('input[name="inputPricePerMillion"]')?.value).toBe("18");
    await clickEl($('button[type="submit"]'));
    await flushMotion();

    expect(h.api.create).toHaveBeenCalledTimes(1);
    const payload = h.api.create.mock.calls[0]![0] as Record<string, unknown>;
    expect(payload).toMatchObject({
      displayName: "OpenAI · GPT-4o",
      provider: "openai-chat-completions",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o",
      apiKey: "sk-secret",
      inputPricePerMillion: 18,
    });
    expect(payload).not.toHaveProperty("scope");
    expect(bodyText()).toContain("已保存");
  });
});
