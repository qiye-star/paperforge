// @vitest-environment happy-dom
/**
 * `TeacherProfileDialog`：地区/教材下拉、当前学段年级勾选（其他学段年级原样保留提交）、
 * 保存请求体、pending/error 展示、Esc/遮罩关闭（Task 13 brief §测试）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";

import type { components } from "@jianti/api-client";

import { buttonByText, chooseOption, click, createMount, type Mounted } from "../settings/shared/domTestUtils";
import { TeacherProfileDialog, type TeacherProfileDialogProps } from "./TeacherProfileDialog";

type WireProfile = components["schemas"]["BankProfileOut"];

let mounted: Mounted;

beforeEach(() => {
  mounted = createMount();
});

afterEach(async () => {
  await mounted.unmount();
  vi.restoreAllMocks();
});

function profile(over: Partial<WireProfile> = {}): WireProfile {
  return { region: "全国", textbook: "人教版", grades: [], ...over };
}

function baseProps(over: Partial<TeacherProfileDialogProps> = {}): TeacherProfileDialogProps {
  return {
    profile: profile(),
    subject: "数学",
    stage: "middle",
    open: true,
    pending: false,
    error: null,
    onSave: vi.fn(),
    onClose: vi.fn(),
    ...over,
  };
}

async function render(over: Partial<TeacherProfileDialogProps> = {}) {
  const props = baseProps(over);
  await mounted.render(createElement(TeacherProfileDialog, props));
  return props;
}

describe("开关", () => {
  it("open=false 不渲染任何内容", async () => {
    await render({ open: false });
    expect(mounted.container.querySelector('[role="dialog"]')).toBeNull();
  });

  it("open=true 渲染 role=dialog，标题与关闭按钮存在", async () => {
    await render();
    const dialog = mounted.container.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    expect(mounted.container.textContent).toContain("我的教学画像");
  });
});

describe("表单初始值与选项", () => {
  it("地区下拉包含全部省份，默认值取 profile.region", async () => {
    await render({ profile: profile({ region: "浙江" }) });
    const select = mounted.container.querySelector("select");
    expect(select?.value).toBe("浙江");
    const options = [...(select?.querySelectorAll("option") ?? [])].map((option) => option.textContent);
    expect(options).toContain("全国");
    expect(options).toContain("浙江");
    expect(options).toContain("台湾");
  });

  it("教材下拉按 subject/stage 给出选项，人教版排最前", async () => {
    await render({ subject: "数学", stage: "middle", profile: profile({ textbook: "人教版" }) });
    const selects = mounted.container.querySelectorAll("select");
    const textbookSelect = selects[1] as HTMLSelectElement;
    const options = [...textbookSelect.querySelectorAll("option")].map((option) => option.textContent);
    expect(options[0]).toBe("人教版");
    expect(options).toContain("其他版本");
    expect(options).not.toContain("人教A版"); // 初中数学场景把人教 A/B 版折叠成统一的「人教版」
  });

  it("当前教材值不在候选列表里时，补在最前面", async () => {
    await render({ subject: "数学", stage: "middle", profile: profile({ textbook: "自编讲义" }) });
    const selects = mounted.container.querySelectorAll("select");
    const textbookSelect = selects[1] as HTMLSelectElement;
    const options = [...textbookSelect.querySelectorAll("option")].map((option) => option.textContent);
    expect(options[0]).toBe("自编讲义");
    expect(textbookSelect.value).toBe("自编讲义");
  });

  it("只列出当前学段的年级勾选项", async () => {
    await render({ stage: "middle" });
    const picker = mounted.container.querySelector(".profile-grade-picker");
    expect(picker?.textContent).toContain("七年级");
    expect(picker?.textContent).toContain("九年级");
    expect(picker?.textContent).not.toContain("高一");
    expect(picker?.textContent).not.toContain("一年级");
  });

  it("profile.grades 命中当前学段的年级显示为已勾选", async () => {
    await render({ stage: "middle", profile: profile({ grades: ["八年级"] }) });
    expect(buttonByText(mounted.container, "八年级")?.className).toContain("active");
    expect(buttonByText(mounted.container, "七年级")?.className).not.toContain("active");
  });
});

describe("年级勾选与保存请求体", () => {
  it("点击勾选/取消当前学段年级", async () => {
    await render({ stage: "middle", profile: profile({ grades: [] }) });
    const button = buttonByText(mounted.container, "七年级");
    await click(button);
    expect(button?.className).toContain("active");
    await click(button);
    expect(button?.className).not.toContain("active");
  });

  it("保存时把地区/教材/年级整体交给 onSave", async () => {
    const props = await render({
      subject: "数学",
      stage: "middle",
      profile: profile({ region: "全国", textbook: "人教版", grades: [] }),
    });
    const [regionSelect] = mounted.container.querySelectorAll("select");
    await chooseOption(regionSelect, "浙江");
    await click(buttonByText(mounted.container, "七年级"));
    await click(buttonByText(mounted.container, "保存画像"));
    expect(props.onSave).toHaveBeenCalledWith({ region: "浙江", textbook: "人教版", grades: ["七年级"] });
  });

  it("其他学段已存的年级不在勾选列表里，但保存时原样保留", async () => {
    const props = await render({ stage: "middle", profile: profile({ grades: ["高一"] }) });
    await click(buttonByText(mounted.container, "七年级"));
    await click(buttonByText(mounted.container, "保存画像"));
    expect(props.onSave).toHaveBeenCalledWith(expect.objectContaining({ grades: expect.arrayContaining(["高一", "七年级"]) }));
  });

  it("父组件换入新的 profile（如取消后重新打开）时草稿重置，不残留上次编辑", async () => {
    const onSave = vi.fn();
    const first = baseProps({ profile: profile({ grades: [] }), onSave });
    await mounted.render(createElement(TeacherProfileDialog, first));
    await click(buttonByText(mounted.container, "七年级")); // 编辑到一半

    const second = baseProps({ profile: profile({ grades: ["九年级"] }), onSave });
    await mounted.render(createElement(TeacherProfileDialog, second));
    await click(buttonByText(mounted.container, "保存画像"));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ grades: ["九年级"] }));
  });
});

describe("pending / error", () => {
  it("pending=true 时保存按钮禁用并显示「保存中…」，关闭按钮也禁用", async () => {
    await render({ pending: true });
    const saveButton = buttonByText(mounted.container, "保存中…");
    expect(saveButton?.disabled).toBe(true);
    const closeButton = mounted.container.querySelector(".dialog-close") as HTMLButtonElement;
    expect(closeButton.disabled).toBe(true);
  });

  it("error 存在时显示错误文案", async () => {
    await render({ error: "同一位置已有同名文件夹" });
    const errorEl = mounted.container.querySelector('[role="alert"]');
    expect(errorEl?.textContent).toBe("同一位置已有同名文件夹");
  });

  it("没有 error 时不渲染错误节点", async () => {
    await render({ error: null });
    expect(mounted.container.querySelector('[role="alert"]')).toBeNull();
  });
});

describe("关闭交互", () => {
  it("点击关闭按钮调用 onClose", async () => {
    const props = await render();
    await click(mounted.container.querySelector(".dialog-close"));
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  it("Esc 关闭（非 pending）", async () => {
    const props = await render({ pending: false });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  it("pending=true 时 Esc 不关闭", async () => {
    const props = await render({ pending: true });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it("点击遮罩本身关闭，点击卡片内部不关闭", async () => {
    const props = await render();
    const backdrop = mounted.container.querySelector(".delete-dialog-backdrop") as HTMLElement;
    backdrop.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(props.onClose).toHaveBeenCalledOnce();

    const onClose2 = vi.fn();
    await mounted.render(createElement(TeacherProfileDialog, baseProps({ onClose: onClose2 })));
    const dialog = mounted.container.querySelector('[role="dialog"]') as HTMLElement;
    dialog.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(onClose2).not.toHaveBeenCalled();
  });
});
