// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

import { Collapse } from "./Collapse";
import { flushMotion, renderWithUi } from "./test-utils";

describe("Collapse", () => {
  it("收起后卸载子树并回调 onExited", async () => {
    const onExited = vi.fn();
    const view = await renderWithUi(<Collapse open id="import-panel" onExited={onExited}><p id="child">内容</p></Collapse>);
    expect(view.container.querySelector("#import-panel #child")).not.toBeNull();
    await view.render(<Collapse open={false} id="import-panel" onExited={onExited}><p id="child">内容</p></Collapse>);
    await flushMotion();
    expect(view.container.querySelector("#child")).toBeNull();
    expect(onExited).toHaveBeenCalledOnce();
    await view.unmount();
  });

  it("keepMounted：收起后保留节点但 hidden", async () => {
    const view = await renderWithUi(<Collapse open={false} keepMounted id="c"><p id="child">内容</p></Collapse>);
    expect(view.container.querySelector("#c")?.hasAttribute("hidden")).toBe(true);
    await view.render(<Collapse open keepMounted id="c"><p id="child">内容</p></Collapse>);
    expect(view.container.querySelector("#c")?.hasAttribute("hidden")).toBe(false);
    await view.render(<Collapse open={false} keepMounted id="c"><p id="child">内容</p></Collapse>);
    await flushMotion();
    expect(view.container.querySelector("#child")).not.toBeNull();
    expect(view.container.querySelector("#c")?.hasAttribute("hidden")).toBe(true);
    await view.unmount();
  });
});
