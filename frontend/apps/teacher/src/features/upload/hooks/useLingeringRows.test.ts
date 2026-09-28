// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

import { useLingeringRows } from "./useLingeringRows";

interface Row { id: string; status: string }

describe("useLingeringRows", () => {
  it("刚离开筛选条件的行多留 1 秒，之后消失；新进来的行立刻出现", async () => {
    vi.useFakeTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    let shown: Row[] = [];
    function Probe({ rows }: { rows: Row[] }) {
      shown = useLingeringRows(rows, (row) => row.status === "reviewing", (row) => row.id);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe, { rows: [{ id: "a", status: "reviewing" }, { id: "b", status: "reviewing" }] })));
    expect(shown.map((r) => r.id)).toEqual(["a", "b"]);
    await act(async () => root.render(createElement(Probe, { rows: [{ id: "a", status: "complete" }, { id: "b", status: "reviewing" }, { id: "c", status: "reviewing" }] })));
    expect(shown.map((r) => r.id)).toEqual(["a", "b", "c"]);
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(shown.map((r) => r.id)).toEqual(["b", "c"]);
    await act(async () => root.unmount());
    vi.useRealTimers();
  });
});
