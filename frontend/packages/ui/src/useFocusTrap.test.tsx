// @vitest-environment happy-dom
import { useRef } from "react";
import { describe, expect, it } from "vitest";

import { useFocusTrap } from "./useFocusTrap";
import { createUiMount, keyOn } from "./test-utils";

function Trap({ open }: { open: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref, open, { isTop: () => true });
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
});
