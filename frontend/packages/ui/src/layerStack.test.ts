// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";

import { useLayer } from "./layerStack";

describe("useLayer", () => {
  it("后打开的一层在上面；它关闭后下面那层回到顶上", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const tops: Record<string, () => boolean> = {};
    function Layer({ name, active }: { name: string; active: boolean }) {
      tops[name] = useLayer(active);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement("div", null, createElement(Layer, { name: "a", active: true }), createElement(Layer, { name: "b", active: true }))));
    expect(tops.a!()).toBe(false);
    expect(tops.b!()).toBe(true);
    await act(async () => root.render(createElement("div", null, createElement(Layer, { name: "a", active: true }), createElement(Layer, { name: "b", active: false }))));
    expect(tops.a!()).toBe(true);
    await act(async () => root.unmount());
  });
});
