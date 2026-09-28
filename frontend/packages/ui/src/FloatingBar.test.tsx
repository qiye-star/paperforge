// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";

import { FloatingBar } from "./FloatingBar";
import { flushMotion, renderWithUi } from "./test-utils";

describe("FloatingBar", () => {
  it("open 时渲染 role=toolbar（不走 portal）；关闭后退场卸载", async () => {
    const view = await renderWithUi(<FloatingBar open ariaLabel="已选题目操作"><button>去组卷</button></FloatingBar>);
    const bar = view.container.querySelector('[role="toolbar"]')!;
    expect(bar.getAttribute("aria-label")).toBe("已选题目操作");
    expect(bar.classList.contains("glass-float")).toBe(true);
    await view.render(<FloatingBar open={false} ariaLabel="已选题目操作"><button>去组卷</button></FloatingBar>);
    await flushMotion();
    expect(view.container.querySelector('[role="toolbar"]')).toBeNull();
    await view.unmount();
  });
});
