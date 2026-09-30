// @vitest-environment happy-dom
/**
 * `/byok` 校级自带 Key 整页挂载。租户端点的查询 / mutation hook 换成可控假体（同 `ModelsPage.test`）。
 *
 * 断言：只列本校（tenant）配置；全校默认徽标与「设为 / 取消全校默认」的请求；API Key 掩码占位、留空不带 `apiKey`、
 * 填了才带；新增请求体 scope 固定 tenant；已存 Key 拉模型列表走 `/models/{id}/discover`；删除默认配置的提示；没有个人范围入口。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";

import { clickEl, confirmIn, createUiMount, dialogByTitle, flushMotion, typeValue, type UiMounted } from "@jianti/ui/test-utils";
import { ApiError, type ModelProfile } from "@jianti/api-client";

import ByokPage from "./ByokPage";
import { makeDiscovered, makeDiscovery, makeProfile, PRESETS } from "./testFixtures";

const h = vi.hoisted(() => ({
  list: { items: [] as unknown[], defaultProfileId: null as string | null },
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
    useModelProfiles: () => ({ data: h.list, isLoading: false, isError: false, refetch: () => Promise.resolve() }),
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
  h.list = { items: [], defaultProfileId: null };
  h.presets = { items: [...PRESETS], usdToCnyRate: 7.2, catalogFetchedAt: "2026-09-20T00:00:00Z" };
  for (const fn of Object.values(h.api)) fn.mockReset();
});

afterEach(async () => {
  await mounted.unmount();
});

const withList = (items: ModelProfile[], defaultProfileId: string | null = null) => {
  h.list = { items, defaultProfileId };
};
const renderPage = () => mounted.render(createElement(ByokPage));

const $ = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const bodyText = () => document.body.textContent ?? "";
const buttonByText = (text: string, root: ParentNode = document.body) =>
  [...root.querySelectorAll("button")].find((node) => node.textContent?.includes(text));
const card = (id: string) => $(`[data-profile-id="${id}"]`);

const SCHOOL_A = makeProfile({ id: "s-1", displayName: "学校 GPT", scope: "tenant", isDefault: false, apiKeyMask: "sk-****1111" });
const SCHOOL_B = makeProfile({ id: "s-2", displayName: "学校千问", scope: "tenant", model: "qwen-vl-max", presetId: null, isDefault: false });
const PLATFORM = makeProfile({ id: "p-1", displayName: "平台 GPT", scope: "platform", isDefault: true });
const PERSONAL = makeProfile({ id: "m-1", displayName: "李老师的模型", scope: "personal", isDefault: false });

describe("列表", () => {
  it("只列本校（tenant）配置，平台与个人配置不出现", async () => {
    withList([PLATFORM, SCHOOL_A, PERSONAL, SCHOOL_B]);
    await renderPage();
    expect(card("s-1")).not.toBeNull();
    expect(card("s-2")).not.toBeNull();
    expect(card("p-1")).toBeNull();
    expect(card("m-1")).toBeNull();
    expect(card("s-1")!.textContent).toContain("Key sk-****1111");
  });

  it("没有自带模型时给引导", async () => {
    withList([PLATFORM]);
    await renderPage();
    expect(bodyText()).toContain("学校还没有自带的模型");
    expect(bodyText()).toContain("还没有设置");
  });

  it("全校默认徽标跟随列表的 defaultProfileId（而不是卡片自己的 isDefault）", async () => {
    withList([PLATFORM, SCHOOL_A, SCHOOL_B], "s-2");
    await renderPage();
    expect(card("s-2")!.querySelector(".pool-default-pill")?.textContent).toBe("全校默认");
    expect(card("s-1")!.querySelector(".pool-default-pill")).toBeNull();
    expect($('[data-byok-default="s-2"]')?.textContent).toContain("学校千问");
  });

  it("全校默认是平台配置时，说明写「平台提供」且没有取消按钮", async () => {
    withList([PLATFORM, SCHOOL_A], "p-1");
    await renderPage();
    const bar = $('[data-byok-default="p-1"]')!;
    expect(bar.textContent).toContain("平台提供");
    expect(buttonByText("取消全校默认", bar)).toBeUndefined();
  });
});

describe("设置全校默认", () => {
  it("点「设为全校默认」发默认请求（参数是配置 id），默认那张没有这个按钮", async () => {
    withList([SCHOOL_A, SCHOOL_B], "s-1");
    h.api.setDefault.mockResolvedValue("s-2");
    await renderPage();
    expect(buttonByText("设为全校默认", card("s-1")!)).toBeUndefined();
    await clickEl(buttonByText("设为全校默认", card("s-2")!));
    await flushMotion();
    expect(h.api.setDefault).toHaveBeenCalledWith("s-2");
    expect(bodyText()).toContain("已将「学校千问」设为全校默认模型");
  });

  it("「取消全校默认」发 null", async () => {
    withList([SCHOOL_A], "s-1");
    h.api.setDefault.mockResolvedValue(null);
    await renderPage();
    await clickEl(buttonByText("取消全校默认"));
    await flushMotion();
    expect(h.api.setDefault).toHaveBeenCalledWith(null);
    expect(bodyText()).toContain("已取消全校默认模型");
  });

  it("停用的配置不能设为默认；服务端拒绝时按错误码提示", async () => {
    withList([SCHOOL_A, { ...SCHOOL_B, enabled: false }]);
    await renderPage();
    expect((buttonByText("设为全校默认", card("s-2")!) as HTMLButtonElement).disabled).toBe(true);

    h.api.setDefault.mockRejectedValue(new ApiError("not_found", 404, "x", {}));
    await clickEl(buttonByText("设为全校默认", card("s-1")!));
    await flushMotion();
    expect($('[role="alert"]')?.textContent).toContain("这条模型配置不存在");
  });
});

describe("API Key 只写不读", () => {
  async function openEditor(profile: ModelProfile) {
    withList([profile]);
    await renderPage();
    await clickEl(buttonByText("编辑", card(profile.id)!));
    await flushMotion();
  }

  it("输入框以掩码作占位、值为空；不改 Key 保存时 PATCH 不带 apiKey", async () => {
    h.api.update.mockResolvedValue({ ...SCHOOL_A, displayName: "学校新名字" });
    await openEditor(SCHOOL_A);
    const key = $<HTMLInputElement>('input[name="apiKey"]')!;
    expect(key.value).toBe("");
    expect(key.placeholder).toBe("当前 sk-****1111");
    expect(document.body.innerHTML).not.toContain('value="sk-****1111"');

    await typeValue($('input[name="displayName"]'), "学校新名字");
    await clickEl($('button[type="submit"]'));
    await flushMotion();
    const call = h.api.update.mock.calls[0]![0] as { id: string; body: Record<string, unknown> };
    expect(call).toEqual({ id: "s-1", body: { displayName: "学校新名字" } });
    expect(Object.keys(call.body)).not.toContain("apiKey");
  });

  it("填了新 Key 才带 apiKey，保存后输入框被清空", async () => {
    h.api.update.mockResolvedValue(SCHOOL_A);
    await openEditor(SCHOOL_A);
    await typeValue($('input[name="apiKey"]'), "sk-brand-new");
    await clickEl($('button[type="submit"]'));
    await flushMotion();
    expect(h.api.update).toHaveBeenCalledWith({ id: "s-1", body: { apiKey: "sk-brand-new" } });
    expect(document.body.innerHTML).not.toContain("sk-brand-new");
  });

  it("没填新 Key 时获取模型列表走已存 Key：POST /models/{id}/discover（只传配置 id）", async () => {
    h.api.discoverStored.mockResolvedValue(makeDiscovery([makeDiscovered()]));
    await openEditor(SCHOOL_A);
    await clickEl(buttonByText("获取模型列表", $("#tenant-model-editor")!));
    await flushMotion();
    expect(h.api.discoverStored).toHaveBeenCalledWith("s-1");
    expect(h.api.discover).not.toHaveBeenCalled();
  });

  it("编辑器里没有「使用范围」/个人入口（scope 固定为本校）", async () => {
    await openEditor(SCHOOL_A);
    const editor = $("#tenant-model-editor")!;
    expect(editor.textContent).not.toContain("使用范围");
    expect(editor.textContent).not.toContain("仅自己");
    expect(editor.textContent).toContain("编辑 学校 GPT");
  });
});

describe("新增", () => {
  it("选模板 → 填 Key → 拉列表 → 选模型 → 保存：请求体 scope 固定 tenant", async () => {
    withList([]);
    h.api.discover.mockResolvedValue(makeDiscovery([makeDiscovered()]));
    h.api.create.mockResolvedValue(makeProfile({ id: "new", scope: "tenant" }));
    await renderPage();

    await clickEl(buttonByText("添加模型", $(".ui-page-header")!));
    await flushMotion();
    expect($("#tenant-model-editor")?.textContent).toContain("添加自带模型");
    await clickEl($('[data-preset-id="openai"]'));
    await typeValue($('input[name="apiKey"]'), "sk-secret");
    await clickEl(buttonByText("获取模型列表", $("#tenant-model-editor")!));
    await flushMotion();
    expect(h.api.discover).toHaveBeenCalledWith({
      presetId: "openai",
      provider: "openai-chat-completions",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-secret",
    });
    await clickEl($('[data-model-id="gpt-4o"]'));
    await clickEl($('button[type="submit"]'));
    await flushMotion();

    expect(h.api.create).toHaveBeenCalledTimes(1);
    expect(h.api.create.mock.calls[0]![0]).toMatchObject({
      scope: "tenant",
      displayName: "OpenAI · GPT-4o",
      model: "gpt-4o",
      apiKey: "sk-secret",
      inputPricePerMillion: 18,
    });
    expect(bodyText()).toContain("已保存");
    expect(document.body.innerHTML).not.toContain("sk-secret");
  });
});

describe("启停与删除", () => {
  it("开关只发 enabled", async () => {
    withList([SCHOOL_A]);
    h.api.update.mockResolvedValue({ ...SCHOOL_A, enabled: false });
    await renderPage();
    await clickEl(card("s-1")!.querySelector('[role="switch"]'));
    await flushMotion();
    expect(h.api.update).toHaveBeenCalledWith({ id: "s-1", body: { enabled: false } });
  });

  it("删除是全校默认的配置时，确认框说明会改用平台默认模型", async () => {
    withList([SCHOOL_A, SCHOOL_B], "s-1");
    h.api.remove.mockResolvedValue(undefined);
    await renderPage();
    await clickEl(card("s-1")!.querySelector('button[aria-label="删除 学校 GPT"]'));
    await flushMotion();
    expect(dialogByTitle("删除这个自带模型").textContent).toContain("改用平台默认模型");
    expect(h.api.remove).not.toHaveBeenCalled();
    await confirmIn("删除这个自带模型");
    expect(h.api.remove).toHaveBeenCalledWith("s-1");
  });

  it("测试连接：失败是琥珀提示", async () => {
    withList([SCHOOL_A]);
    h.api.test.mockResolvedValue({ ok: false, message: "超时" });
    await renderPage();
    await clickEl(buttonByText("测试连接", card("s-1")!));
    await flushMotion();
    expect(card("s-1")!.querySelector(".pool-feedback.attention-soft")?.textContent).toContain("连接失败：超时");
  });
});
