// @vitest-environment happy-dom
import { m } from "motion/react";
import { describe, expect, it } from "vitest";

import { createUiMount } from "./test-utils";

describe("MotionProvider", () => {
  it("strict：m.* 能渲染", async () => {
    const view = createUiMount();
    await view.render(<m.div id="ok" initial={{ opacity: 0 }} animate={{ opacity: 1 }} />);
    expect(view.container.querySelector("#ok")).not.toBeNull();
    await view.unmount();
  });
});
