// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";

import { CountUp } from "./CountUp";
import { flushMotion, renderWithUi } from "./test-utils";

describe("CountUp", () => {
  it("第一次直接显示终值；值变化后落到新值；format 生效", async () => {
    const view = await renderWithUi(<CountUp value={7} format={(n) => `${n} 份`} />);
    expect(view.container.textContent).toBe("7 份");
    await view.render(<CountUp value={9} format={(n) => `${n} 份`} />);
    await flushMotion();
    expect(view.container.textContent).toBe("9 份");
    expect(view.container.querySelector(".ui-count")).not.toBeNull();
    await view.unmount();
  });
});
