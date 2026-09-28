// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";

import { StatusMark } from "./StatusMark";
import { flushMotion, renderWithUi } from "./test-utils";

describe("StatusMark", () => {
  it("role=img + aria-label；每种 kind 一个修饰类", async () => {
    const view = await renderWithUi(<StatusMark kind="attention" label="待审核" />);
    const mark = view.container.querySelector(".ui-status-mark")!;
    expect(mark.getAttribute("role")).toBe("img");
    expect(mark.getAttribute("aria-label")).toBe("待审核");
    expect(mark.classList.contains("sm-attention")).toBe(true);
    await view.unmount();
  });

  it("首屏不画笔画；kind 变化后新形状带 ui-draw，旧形状退场", async () => {
    const view = await renderWithUi(<StatusMark kind="running" label="识题中" />);
    expect(view.container.querySelector(".ui-draw")).toBeNull();
    await view.render(<StatusMark kind="done" label="已完成" />);
    await flushMotion();
    const mark = view.container.querySelector(".ui-status-mark")!;
    expect(mark.classList.contains("sm-done")).toBe(true);
    expect(mark.getAttribute("aria-label")).toBe("已完成");
    expect(mark.querySelectorAll(".ui-status-glyph")).toHaveLength(1);
    expect(mark.querySelector(".tick.ui-draw")).not.toBeNull();
    await view.unmount();
  });
});
