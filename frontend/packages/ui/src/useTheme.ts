/**
 * 09c §4.14 / §2.8：外观状态是一个模块级外部 store（useSyncExternalStore），顶栏的外观按钮、图表配色、
 * 以后任何读主题的组件共用一份；写入时同步改 <html>，所以 View Transitions 的回调里改完就能截到新画面。
 */
import { useMemo, useSyncExternalStore } from "react";

import { writePref } from "./storage";
import {
  applyGlass, applyTheme, GLASS_KEY, readGlassPref, readThemePref, resolveTheme, THEME_KEY,
  type ResolvedTheme, type ThemePref,
} from "./theme";

interface ThemeState {
  pref: ThemePref;
  resolved: ResolvedTheme;
  glass: boolean;
}

let state: ThemeState | null = null;
const listeners = new Set<() => void>();
let systemQuery: MediaQueryList | null = null;

function current(): ThemeState {
  if (!state) {
    const pref = readThemePref();
    state = { pref, resolved: resolveTheme(pref), glass: readGlassPref() };
  }
  return state;
}

function emit(next: ThemeState): void {
  state = next;
  applyTheme(next.resolved);
  applyGlass(next.glass);
  listeners.forEach((listener) => listener());
}

function watchSystem(): void {
  if (systemQuery || typeof window.matchMedia !== "function") return;
  systemQuery = window.matchMedia("(prefers-color-scheme: dark)");
  systemQuery.addEventListener?.("change", () => {
    const now = current();
    if (now.pref === "system") emit({ ...now, resolved: resolveTheme("system") });
  });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  watchSystem();
  return () => listeners.delete(listener);
}

export function setThemePref(pref: ThemePref): void {
  writePref(THEME_KEY, pref);
  emit({ ...current(), pref, resolved: resolveTheme(pref) });
}

export function setGlassPref(on: boolean): void {
  writePref(GLASS_KEY, on ? "on" : "off");
  emit({ ...current(), glass: on });
}

export function useTheme() {
  const snapshot = useSyncExternalStore(subscribe, current, current);
  return { ...snapshot, setPref: setThemePref, setGlass: setGlassPref };
}

/** 读计算后的 CSS 变量（名字不带 `--`）；主题切换时重算。给图表这类只能吃颜色字符串的地方用。 */
export function useThemeColors<K extends string>(names: readonly K[]): Record<K, string> {
  const { resolved } = useTheme();
  const key = names.join("|");
  return useMemo(() => {
    // resolved 是重算的触发器：主题一变，<html> 上同名变量的计算值就变了，
    // 但函数体不直接读它（读的是 document 的当前计算值）——显式引用一下，让依赖数组名副其实。
    void resolved;
    const style = getComputedStyle(document.documentElement);
    const out = {} as Record<K, string>;
    for (const name of key.split("|") as K[]) out[name] = style.getPropertyValue(`--${name}`).trim();
    return out;
  }, [resolved, key]);
}

/** 测试用：丢掉模块内缓存的状态与系统监听。 */
export function resetThemeStoreForTests(): void {
  state = null;
  systemQuery = null;
  listeners.clear();
}
