/**
 * 09c §2.8（决策 49）：外观偏好。`jianti.theme` = light | dark | system（默认 system），`jianti.glass` = on | off（默认 on）。
 * 生效方式：<html data-theme="light|dark">（system 时解析后照样写上）与 <html class="no-glass">。
 * 三个应用的 main.tsx 在 createRoot 之前同步调用 applyStoredTheme()，避免闪白。
 */
import { readPref } from "./storage";

export type ThemePref = "light" | "dark" | "system";
export type ResolvedTheme = "light" | "dark";

export const THEME_KEY = "jianti.theme";
export const GLASS_KEY = "jianti.glass";

const PREFS: readonly ThemePref[] = ["light", "dark", "system"];

export function readThemePref(): ThemePref {
  const raw = readPref(THEME_KEY);
  return PREFS.includes(raw as ThemePref) ? (raw as ThemePref) : "system";
}

export function readGlassPref(): boolean {
  return readPref(GLASS_KEY) !== "off";
}

export function systemPrefersDark(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches;
}

export function resolveTheme(pref: ThemePref): ResolvedTheme {
  if (pref === "system") return systemPrefersDark() ? "dark" : "light";
  return pref;
}

export function applyTheme(theme: ResolvedTheme): void {
  document.documentElement.dataset.theme = theme;
}

export function applyGlass(on: boolean): void {
  document.documentElement.classList.toggle("no-glass", !on);
}

export function applyStoredTheme(): void {
  applyTheme(resolveTheme(readThemePref()));
  applyGlass(readGlassPref());
}
