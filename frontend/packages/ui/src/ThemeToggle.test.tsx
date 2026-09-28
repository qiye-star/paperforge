// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ThemeToggle } from "./ThemeToggle";
import { GLASS_KEY, THEME_KEY } from "./theme";
import { clickEl, createUiMount, flushMotion, type UiMounted } from "./test-utils";
import { resetThemeStoreForTests } from "./useTheme";

let view: UiMounted | null = null;
beforeEach(() => {
  localStorage.clear();
  resetThemeStoreForTests();
  vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
  }) as unknown as MediaQueryList);
});
afterEach(async () => {
  await view?.unmount();
  view = null;
  vi.restoreAllMocks();
});

describe("ThemeToggle", () => {
  it("菜单三项单选 + 磨砂开关；没有 View Transitions 时直接切（happy-dom 走这条路）", async () => {
    view = createUiMount();
    await view.render(<ThemeToggle />);
    const button = view.container.querySelector<HTMLButtonElement>(".ui-theme-btn")!;
    expect(button.getAttribute("aria-label")).toBe("外观：跟随系统");
    await clickEl(button);
    const items = [...view.container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
    expect(items.map((item) => item.textContent)).toEqual(["浅色", "深色", "跟随系统"]);
    expect(items[2]!.getAttribute("aria-checked")).toBe("true");
    await clickEl(items[1]);
    await flushMotion();
    expect(localStorage.getItem(THEME_KEY)).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(button.getAttribute("aria-label")).toBe("外观：深色");
    await clickEl(button);
    const glass = view.container.querySelector<HTMLButtonElement>('[role="menuitemcheckbox"]')!;
    expect(glass.getAttribute("aria-checked")).toBe("true");
    await clickEl(glass);
    expect(localStorage.getItem(GLASS_KEY)).toBe("off");
    expect(document.documentElement.classList.contains("no-glass")).toBe(true);
  });
});
