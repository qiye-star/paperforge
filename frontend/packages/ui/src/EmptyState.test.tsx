// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";

import { EmptyState, SkeletonRows } from "./EmptyState";
import { renderWithUi } from "./test-utils";

describe("EmptyState / SkeletonRows", () => {
  it("空状态：静止的灰色圈题 + 标题 + 说明 + 操作", async () => {
    const view = await renderWithUi(<EmptyState title="没有符合条件的题目" description="换个筛选试试" action={<button>清除筛选</button>} />);
    expect(view.container.querySelector(".ui-empty svg.ui-loop.tone-muted")).not.toBeNull();
    expect(view.container.querySelector(".ui-loop.drawing")).toBeNull();
    expect(view.container.textContent).toContain("没有符合条件的题目");
    expect(view.container.querySelector(".ui-empty button")?.textContent).toBe("清除筛选");
    await view.unmount();
  });

  it("骨架：行数、aria-busy、视觉隐藏的状态文字", async () => {
    const view = await renderWithUi(<SkeletonRows rows={6} variant="question" label="正在加载题库…" />);
    const root = view.container.querySelector(".ui-skel-rows")!;
    expect(root.getAttribute("aria-busy")).toBe("true");
    expect(root.querySelectorAll(".ui-skel-row")).toHaveLength(6);
    expect(root.querySelector('[role="status"]')?.textContent).toBe("正在加载题库…");
    await view.unmount();
  });
});
