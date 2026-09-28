// @vitest-environment happy-dom
import { useRef } from "react";
import { describe, expect, it } from "vitest";

import { useFocusTrap } from "./useFocusTrap";
import { createUiMount, keyOn } from "./test-utils";

function Trap({ open, companions }: { open: boolean; companions?: () => HTMLElement[] }) {
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref, open, { isTop: () => true, companions });
  return open ? (
    <div ref={ref} tabIndex={-1} id="trap">
      <button id="first">一</button>
      <button id="last">二</button>
    </div>
  ) : null;
}

describe("useFocusTrap", () => {
  it("打开时聚焦第一个；Tab 在末尾绕回开头；关闭后焦点回到打开前的元素", async () => {
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();
    const view = createUiMount();
    await view.render(<Trap open />);
    expect(document.activeElement?.id).toBe("first");
    (document.getElementById("last") as HTMLButtonElement).focus();
    await keyOn(document.activeElement, "Tab");
    expect(document.activeElement?.id).toBe("first");
    await keyOn(document.activeElement, "Tab", { shiftKey: true });
    expect(document.activeElement?.id).toBe("last");
    await view.render(<Trap open={false} />);
    expect(document.activeElement).toBe(outside);
    await view.unmount();
    outside.remove();
  });

  it("companions：Tab 按「容器 → 伙伴」循环，焦点在伙伴里不算跑出去", async () => {
    const side = document.createElement("div");
    side.innerHTML = '<button id="side">伙伴</button>';
    document.body.appendChild(side);
    const view = createUiMount();
    await view.render(<Trap open companions={() => [side]} />);
    (document.getElementById("last") as HTMLButtonElement).focus();
    await keyOn(document.activeElement, "Tab");
    expect(document.activeElement?.id).toBe("side");
    await keyOn(document.activeElement, "Tab");
    expect(document.activeElement?.id).toBe("first");
    await keyOn(document.activeElement, "Tab", { shiftKey: true });
    expect(document.activeElement?.id).toBe("side");
    await view.unmount();
    side.remove();
  });
});
