// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applyGlass, applyStoredTheme, GLASS_KEY, readGlassPref, readThemePref, resolveTheme, THEME_KEY } from "./theme";

function mockSystemDark(dark: boolean) {
  vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
    matches: query.includes("dark") ? dark : false,
    media: query, onchange: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }) as unknown as MediaQueryList);
}

beforeEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.theme;
  document.documentElement.classList.remove("no-glass");
});
afterEach(() => vi.restoreAllMocks());

describe("主题偏好", () => {
  it("默认跟随系统；非法值也按跟随系统", () => {
    expect(readThemePref()).toBe("system");
    localStorage.setItem(THEME_KEY, "sepia");
    expect(readThemePref()).toBe("system");
    localStorage.setItem(THEME_KEY, "dark");
    expect(readThemePref()).toBe("dark");
  });

  it("跟随系统时按 matchMedia 解析", () => {
    mockSystemDark(true);
    expect(resolveTheme("system")).toBe("dark");
    mockSystemDark(false);
    expect(resolveTheme("system")).toBe("light");
    expect(resolveTheme("dark")).toBe("dark");
  });

  it("applyStoredTheme 在 <html> 上写 data-theme 与 no-glass", () => {
    mockSystemDark(false);
    localStorage.setItem(THEME_KEY, "dark");
    localStorage.setItem(GLASS_KEY, "off");
    applyStoredTheme();
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.classList.contains("no-glass")).toBe(true);
    applyGlass(true);
    expect(document.documentElement.classList.contains("no-glass")).toBe(false);
  });

  it("localStorage 抛错时降级为默认值，不抛", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
    expect(readThemePref()).toBe("system");
    expect(readGlassPref()).toBe(true);
  });
});
