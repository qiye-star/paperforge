// @vitest-environment happy-dom
/** 「今天先复习」叠放：三张以上时，看过的那张滑出（out），后面依次上移。 */
import { renderWithUi } from "@jianti/ui/test-utils";
import { describe, expect, it, vi } from "vitest";

import { click, makeMistake, makeQuestion } from "../results/learningTestKit";
import { ReviewStack } from "./ReviewStack";

describe("ReviewStack", () => {
  it("先看下一道：l0 → out，l1 → l0，l2 → l1，其余隐藏；不能练的题不给「现在重做」", async () => {
    const items = ["一", "二", "三", "四"].map((name, index) =>
      makeMistake({ questionId: `m-${index}`, question: makeQuestion({ stem: name }), practicable: index !== 1 }),
    );
    const onRedo = vi.fn();
    const mounted = await renderWithUi(<ReviewStack items={items} redoPendingKey={null} onRedo={onRedo} />);
    const layers = () => [...mounted.container.querySelectorAll(".sm-sc")].map((element) => element.getAttribute("data-stack-layer"));
    expect(layers()).toEqual(["l0", "l1", "l2", "out"]);
    await click(mounted.container.querySelector('[data-stack-layer="l0"] [data-stack-next]'));
    expect(layers()).toEqual(["out", "l0", "l1", "l2"]);
    // 现在最上面是第二道（不能练）：没有「现在重做」
    expect(mounted.container.querySelector('[data-stack-layer="l0"]')?.textContent).not.toContain("现在重做");
    expect(mounted.container.querySelector('[data-stack-layer="l1"]')?.getAttribute("aria-hidden")).toBe("true");
    await mounted.unmount();
  });
});
