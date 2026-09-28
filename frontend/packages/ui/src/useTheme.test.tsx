// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { THEME_KEY } from "./theme";
import { resetThemeStoreForTests, useTheme, useThemeColors } from "./useTheme";

let listeners: Array<(event: { matches: boolean }) => void> = [];
let systemDark = false;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  listeners = [];
  systemDark = false;
  vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
    get matches() { return query.includes("dark") ? systemDark : false; },
    media: query, onchange: null,
    addEventListener: (_: string, cb: (event: { matches: boolean }) => void) => listeners.push(cb),
    removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
  }) as unknown as MediaQueryList);
  resetThemeStoreForTests();
});
afterEach(() => vi.restoreAllMocks());

function Probe() {
  const theme = useTheme();
  return (
    <div>
      <span id="state">{`${theme.pref}/${theme.resolved}/${theme.glass ? "glass" : "solid"}`}</span>
      <button id="dark" onClick={() => theme.setPref("dark")} />
      <button id="system" onClick={() => theme.setPref("system")} />
      <button id="solid" onClick={() => theme.setGlass(false)} />
    </div>
  );
}

async function mount(node: React.ReactNode) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(node));
  return { host, unmount: () => act(async () => root.unmount()) };
}

describe("useTheme", () => {
  it("显式选择写进本机并立即生效", async () => {
    const view = await mount(<Probe />);
    expect(view.host.querySelector("#state")!.textContent).toBe("system/light/glass");
    await act(async () => (view.host.querySelector("#dark") as HTMLButtonElement).click());
    expect(view.host.querySelector("#state")!.textContent).toBe("dark/dark/glass");
    expect(localStorage.getItem(THEME_KEY)).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    await act(async () => (view.host.querySelector("#solid") as HTMLButtonElement).click());
    expect(document.documentElement.classList.contains("no-glass")).toBe(true);
    await view.unmount();
  });

  it("跟随系统时系统切换会重算；显式选择时不受影响", async () => {
    const view = await mount(<Probe />);
    systemDark = true;
    await act(async () => listeners.forEach((cb) => cb({ matches: true })));
    expect(view.host.querySelector("#state")!.textContent).toBe("system/dark/glass");
    await act(async () => (view.host.querySelector("#dark") as HTMLButtonElement).click());
    systemDark = false;
    await act(async () => listeners.forEach((cb) => cb({ matches: false })));
    expect(view.host.querySelector("#state")!.textContent).toBe("dark/dark/glass");
    await view.unmount();
  });

  it("useThemeColors 读计算后的 CSS 变量，主题变化时重算", async () => {
    document.documentElement.style.setProperty("--c-blue", "#2563B8");
    function Colors() {
      const colors = useThemeColors(["c-blue"] as const);
      const theme = useTheme();
      return <button id="c" onClick={() => theme.setPref("dark")}>{colors["c-blue"]}</button>;
    }
    const view = await mount(<Colors />);
    expect(view.host.querySelector("#c")!.textContent).toBe("#2563B8");
    document.documentElement.style.setProperty("--c-blue", "#7AA8EE");
    await act(async () => (view.host.querySelector("#c") as HTMLButtonElement).click());
    expect(view.host.querySelector("#c")!.textContent).toBe("#7AA8EE");
    document.documentElement.style.removeProperty("--c-blue");
    await view.unmount();
  });
});
