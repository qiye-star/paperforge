/**
 * 成绩揭晓「每份只演一次」（学生端设计稿「设计语言」·动效）：得分环第一次看到这份成绩时从 0 画到终点，
 * 之后再进来直接显示终值。已看过的 id 记在本机 localStorage。
 *
 * 读写都包 try/catch：隐私模式、禁用存储、配额满时 localStorage 访问会抛错——此时一律当作「看过了」，
 * 直接显示终值（宁可少一次动画，也不要每次进来都重演）。
 *
 * 用法：组件渲染时用 `hasRevealed` 做一次**纯读取**决定要不要演（放在 useState 初始化里，StrictMode 双调也
 * 得到同一结果），在 effect 里 `markRevealed` 写入——不要在渲染阶段写存储。
 */
import { useEffect, useState } from "react";

export const REVEALED_STORAGE_KEY = "jianti.student.revealed";
/** 只留最近这么多条，避免无限增长。 */
const MAX_ENTRIES = 300;

function readList(): string[] {
  const raw = window.localStorage.getItem(REVEALED_STORAGE_KEY);
  if (!raw) return [];
  const parsed: unknown = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
}

/** 这份成绩是否已经揭晓过。存储不可用时返回 true（不演，直接给终值）。 */
export function hasRevealed(id: string): boolean {
  try {
    return readList().includes(id);
  } catch {
    return true;
  }
}

/** 记下已揭晓。失败静默（下次读同样会失败 → 同样不演）。 */
export function markRevealed(id: string): void {
  try {
    const list = readList().filter((item) => item !== id);
    list.push(id);
    window.localStorage.setItem(REVEALED_STORAGE_KEY, JSON.stringify(list.slice(-MAX_ENTRIES)));
  } catch {
    // 存储不可用：什么也不做
  }
}

/**
 * 「每份只演一次」：挂载时纯读取决定演不演（StrictMode 双调初始化也一致），effect 里记下已看过。
 * `id` 为空时不演。
 */
export function useRevealOnce(id: string | null | undefined): boolean {
  const [reveal] = useState(() => Boolean(id) && !hasRevealed(id as string));
  useEffect(() => {
    if (id) markRevealed(id);
  }, [id]);
  return reveal;
}
