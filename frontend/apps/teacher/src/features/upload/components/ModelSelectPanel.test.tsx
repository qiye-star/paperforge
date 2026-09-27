// @vitest-environment happy-dom
/**
 * `ModelSelectPanel` 的关键分支：**没有已启用配置时是"等待模型配置"这个合法静止态，不是错误**
 * （docs/rebuild/10 §1.5）。
 *
 * 断言三条：
 * 1. 等待态给出重试说明与去配置的入口。
 * 2. 文案里不出现"失败/错误"，容器也不带错误样式类。
 * 3. 读取模型配置**失败**时也只是中性一句（上传不受影响），同样不报错。
 *
 * 面板里有 react-router 的 `<Link>`（去配置模型），整棵渲染在 `<MemoryRouter>` 里。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";

import type { ModelProfile } from "@jianti/api-client";

import { ModelSelectPanel } from "./ModelSelectPanel";

/** 只关心面板读的几个字段，其余用占位填满（生成的契约字段多且与本测试无关）。 */
function profile(id: string, displayName: string, over: Partial<ModelProfile> = {}): ModelProfile {
  return {
    id,
    displayName,
    enabled: true,
    isMultimodal: true,
    provider: "openai",
    model: "gpt-4o",
    ...over,
  } as ModelProfile;
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.clearAllMocks();
});

async function renderPanel(props: {
  profiles: readonly ModelProfile[];
  isLoading?: boolean;
  hasError?: boolean;
  selectedProfileId?: string | null;
  defaultProfileId?: string | null;
}): Promise<{ onSelect: ReturnType<typeof vi.fn> }> {
  const onSelect = vi.fn();
  await act(async () => {
    root.render(
      createElement(
        MemoryRouter,
        null,
        createElement(ModelSelectPanel, {
          profiles: props.profiles,
          isLoading: props.isLoading ?? false,
          hasError: props.hasError ?? false,
          selectedProfileId: props.selectedProfileId ?? null,
          defaultProfileId: props.defaultProfileId ?? null,
          onSelect,
        }),
      ),
    );
  });
  return { onSelect };
}

describe("没有任何已启用配置", () => {
  it("显示「等待模型配置」静止态，并说清重试不重传", async () => {
    await renderPanel({ profiles: [] });

    const text = container.textContent ?? "";
    expect(text).toContain("等待模型配置");
    expect(text).toContain("还没有启用任何模型配置");
    expect(text).toContain("任务会停在「等待模型配置」，配好后直接重试，不用重新上传。");

    // 去配置的入口。
    const link = container.querySelector(".upload-model-setting.waiting a");
    expect(link?.getAttribute("href")).toBe("/settings/models");
  });

  it("不是错误态——没有失败文案，也没有错误样式类", async () => {
    await renderPanel({ profiles: [] });

    const section = container.querySelector(".upload-model-setting");
    expect(section?.className).toContain("waiting");
    expect(section?.className).not.toContain("error");

    const text = container.textContent ?? "";
    expect(text).not.toContain("失败");
    expect(text).not.toContain("错误");
  });

  it("只有被禁用的配置时也走同一分支（enabled 才是判据）", async () => {
    await renderPanel({ profiles: [profile("p1", "备用模型", { enabled: false })] });
    expect(container.textContent).toContain("等待模型配置");
  });
});

describe("读取模型配置失败", () => {
  it("中性提示，不报错、不说上传受影响", async () => {
    await renderPanel({ profiles: [], hasError: true });

    const text = container.textContent ?? "";
    expect(text).toContain("暂时无法读取模型配置，上传不受影响。");
    expect(text).not.toContain("失败");
    expect(container.querySelector(".upload-model-setting.waiting")).toBeNull();
  });
});

describe("有已启用配置", () => {
  it("列出启用的配置，非多模态的带标注", async () => {
    await renderPanel({
      profiles: [
        profile("p1", "主力模型"),
        profile("p2", "轻量模型", { isMultimodal: false, enabled: false }),
      ],
      selectedProfileId: "p1",
    });

    const options = [...container.querySelectorAll("option")];
    expect(options.map((option) => option.textContent)).toEqual(["主力模型"]);
    expect(container.textContent).not.toContain("等待模型配置");
  });
});

describe("默认值上报（findings fix round 2，finding #2）", () => {
  it("没有显式选择时，把面板显示的默认配置上报给父级", async () => {
    const { onSelect } = await renderPanel({
      profiles: [profile("p1", "主力模型"), profile("p2", "备用模型")],
    });

    // 面板显示的就是上报的值——父级拿它同时喂展示与实际入队，两者不会再分叉。
    expect((container.querySelector("select") as HTMLSelectElement).value).toBe("p1");
    expect(onSelect).toHaveBeenCalledWith("p1");
  });

  it("已有显式选择时不改选", async () => {
    const { onSelect } = await renderPanel({
      profiles: [profile("p1", "主力模型"), profile("p2", "备用模型")],
      selectedProfileId: "p2",
    });

    expect((container.querySelector("select") as HTMLSelectElement).value).toBe("p2");
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("没有启用配置时不上报任何值", async () => {
    const { onSelect } = await renderPanel({ profiles: [profile("p1", "备用模型", { enabled: false })] });
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe("没有显式选择时的默认项（docs/rebuild/10c：全校默认由学校管理员设置）", () => {
  it("优先用全校默认，而不是列表里的第一个", async () => {
    const { onSelect } = await renderPanel({
      profiles: [profile("p1", "我的模型"), profile("p2", "本校共享")],
      defaultProfileId: "p2",
    });
    expect((container.querySelector("select") as HTMLSelectElement).value).toBe("p2");
    expect(onSelect).toHaveBeenCalledWith("p2");
  });

  it("没有全校默认时优先选支持看图的配置", async () => {
    const { onSelect } = await renderPanel({
      profiles: [profile("p1", "纯文本", { isMultimodal: false }), profile("p2", "看图模型")],
    });
    expect(onSelect).toHaveBeenCalledWith("p2");
  });

  it("全校默认已停用时不选它", async () => {
    const { onSelect } = await renderPanel({
      profiles: [profile("p1", "我的模型"), profile("p2", "本校共享", { enabled: false })],
      defaultProfileId: "p2",
    });
    expect(onSelect).toHaveBeenCalledWith("p1");
  });
});
