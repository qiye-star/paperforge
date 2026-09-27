// @vitest-environment happy-dom
/** `ProfileCard`：`canManage=false` 整张卡只读；范围标签；默认徽标；测试状态；操作回调。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";

import type { ModelProfile } from "@jianti/api-client";

import { buttonByText, click, createMount, type Mounted } from "../shared/domTestUtils";
import { ProfileCard, type CardFeedback } from "./ProfileCard";
import { makeProfile } from "./testFixtures";

let mounted: Mounted;

beforeEach(() => {
  mounted = createMount();
});

afterEach(async () => {
  await mounted.unmount();
});

async function renderCard(profile: ModelProfile, over: { isDefault?: boolean; feedback?: CardFeedback | null } = {}) {
  const handlers = { onTest: vi.fn(), onEdit: vi.fn(), onToggleEnabled: vi.fn(), onDelete: vi.fn() };
  await mounted.render(
    createElement(ProfileCard, {
      profile,
      logo: "openai",
      isDefault: over.isDefault ?? false,
      editing: false,
      busyAction: null,
      anyBusy: false,
      feedback: over.feedback ?? null,
      ...handlers,
    }),
  );
  return handlers;
}

describe("权限", () => {
  it("canManage=false 时不渲染任何操作按钮", async () => {
    await renderCard(makeProfile({ scope: "platform", canManage: false, createdBy: null }));
    expect(mounted.container.querySelectorAll("button")).toHaveLength(0);
    expect(mounted.container.textContent).toContain("只读");
  });

  it("canManage=true 时有测试、编辑、停用、删除", async () => {
    const handlers = await renderCard(makeProfile());
    await click(buttonByText(mounted.container, "测试连接"));
    await click(buttonByText(mounted.container, "编辑"));
    await click(buttonByText(mounted.container, "停用"));
    await click(mounted.container.querySelector('button[aria-label^="删除"]'));

    expect(handlers.onTest).toHaveBeenCalledOnce();
    expect(handlers.onEdit).toHaveBeenCalledOnce();
    expect(handlers.onToggleEnabled).toHaveBeenCalledOnce();
    expect(handlers.onDelete).toHaveBeenCalledOnce();
  });

  it("停用的配置显示「启用」，且不能测试连接", async () => {
    await renderCard(makeProfile({ enabled: false }));
    expect(buttonByText(mounted.container, "启用")).toBeDefined();
    expect(buttonByText(mounted.container, "测试连接")?.disabled).toBe(true);
    expect(mounted.container.textContent).toContain("已停用");
  });
});

describe("范围标签", () => {
  it.each([
    [{ scope: "platform", canManage: false } as const, "平台提供"],
    [{ scope: "tenant" } as const, "本校共享"],
    [{ scope: "personal" } as const, "我的"],
    [{ scope: "personal", canManage: false } as const, "个人"],
  ])("%o → %s", async (over, label) => {
    await renderCard(makeProfile(over));
    expect(mounted.container.querySelector(".model-scope-pill")?.textContent).toBe(label);
  });
});

describe("展示", () => {
  it("模型、Key 掩码、看图、价格与默认徽标", async () => {
    await renderCard(makeProfile({ isMultimodal: false }), { isDefault: true });
    const text = mounted.container.textContent ?? "";
    expect(text).toContain("gpt-4o");
    expect(text).toContain("sk-****abcd");
    expect(text).toContain("不支持看图");
    expect(text).toContain("输入 ¥18/1M");
    expect(text).toContain("缓存输入 按输入价");
    expect(mounted.container.querySelector(".model-default-pill")?.textContent).toBe("全校默认");
    expect(mounted.container.querySelector(".provider-avatar img")).not.toBeNull();
  });

  it("最近测试结果", async () => {
    await renderCard(makeProfile());
    expect(mounted.container.querySelector(".connection-state")?.textContent).toBe("尚未测试");
    await mounted.render(
      createElement(ProfileCard, {
        profile: makeProfile({ lastTestedAt: "2026-09-20T08:00:00Z", lastTestStatus: "failed", lastTestMessage: "401" }),
        logo: null,
        isDefault: false,
        editing: false,
        busyAction: null,
        anyBusy: false,
        feedback: null,
        onTest: vi.fn(),
        onEdit: vi.fn(),
        onToggleEnabled: vi.fn(),
        onDelete: vi.fn(),
      }),
    );
    const state = mounted.container.querySelector(".connection-state");
    expect(state?.className).toContain("failed");
    expect(state?.textContent).toContain("连接异常");
    expect(mounted.container.querySelector(".model-card-feedback.error")?.textContent).toBe("401");
    expect(mounted.container.querySelector(".provider-avatar.initial")?.textContent).toBe("O");
  });

  it("本次测试的反馈覆盖上次的失败说明", async () => {
    await renderCard(makeProfile({ lastTestedAt: "2026-09-20T08:00:00Z", lastTestStatus: "failed", lastTestMessage: "401" }), {
      feedback: { tone: "success", text: "连接成功：OK" },
    });
    const feedback = mounted.container.querySelectorAll(".model-card-feedback");
    expect(feedback).toHaveLength(1);
    expect(feedback[0]?.textContent).toBe("连接成功：OK");
  });
});
