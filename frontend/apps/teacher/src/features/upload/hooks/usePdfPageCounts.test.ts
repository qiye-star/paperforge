// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

import { usePdfPageCounts } from "./usePdfPageCounts";

describe("usePdfPageCounts", () => {
  it("逐个读页数；读不了的记 error；同一个 File 不重复读", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const good = new File(["%PDF"], "a.pdf");
    const bad = new File(["x"], "b.pdf");
    const open = vi.fn(async (bytes: ArrayBuffer) => {
      if (bytes.byteLength === 1) throw new Error("broken");
      return { numPages: 8, destroy: vi.fn() };
    });
    let latest = new Map<File, number | "error">();
    function Probe({ files }: { files: File[] }) {
      latest = usePdfPageCounts(files, open);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe, { files: [good, bad] })));
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(latest.get(good)).toBe(8);
    expect(latest.get(bad)).toBe("error");
    await act(async () => root.render(createElement(Probe, { files: [good] })));
    expect(open).toHaveBeenCalledTimes(2);
    await act(async () => root.unmount());
  });
});
