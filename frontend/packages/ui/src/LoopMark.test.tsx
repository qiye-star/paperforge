// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";

import { LoopMark } from "./LoopMark";
import { renderWithUi } from "./test-utils";

describe("LoopMark", () => {
  it("静止时是一整圈；animated 加循环类；once 加画一圈类；bars 画三道横条", async () => {
    const view = await renderWithUi(
      <>
        <LoopMark size={20} />
        <LoopMark size={20} animated />
        <LoopMark size={88} animated="once" bars />
      </>,
    );
    const marks = view.container.querySelectorAll("svg.ui-loop");
    expect(marks).toHaveLength(3);
    expect(marks[0]!.getAttribute("aria-hidden")).toBe("true");
    expect(marks[0]!.classList.contains("drawing")).toBe(false);
    expect(marks[1]!.classList.contains("drawing")).toBe(true);
    expect(marks[2]!.classList.contains("draw-once")).toBe(true);
    expect(marks[2]!.querySelectorAll("rect")).toHaveLength(3);
    await view.unmount();
  });

  it("有 title 时可以朗读", async () => {
    const view = await renderWithUi(<LoopMark size={20} title="保存中" />);
    expect(view.container.querySelector('svg[role="img"]')?.getAttribute("aria-label")).toBe("保存中");
    await view.unmount();
  });
});
