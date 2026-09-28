/**
 * 作业首页的纯展示规则（docs/rebuild/13 Task 17、学生端设计稿「作业首页」）：状态文案、筛选分组、
 * 最近要交、截止与剩余时间的说法。不碰 React，便于单测。
 *
 * 状态只有学生侧折叠后的四个（R1）：`assigned` 未开始 / `in_progress` 作答中 / `grading` 批改中 / `published` 已出分。
 * 「截止 / 关闭」不是状态，是作业层面的只读标记（`pastDue` / `closed`），未交的作业照样留在「待完成」里，只是只能查看。
 */
import type { MyAssignment } from "@jianti/api-client";

export type AssignmentFilter = "all" | "todo" | "grading" | "done";
export type AnswerModeValue = MyAssignment["answerMode"];

export const STATUS_LABEL: Record<MyAssignment["status"], string> = {
  assigned: "未开始",
  in_progress: "作答中",
  grading: "批改中",
  published: "已出分",
};

export const ANSWER_MODE_LABEL: Record<AnswerModeValue, string> = {
  online: "在线作答",
  photo: "拍照上传",
  both: "在线作答，可拍照上传",
};

/** 剩余不到 6 小时算「快截止」，用琥珀色（学生端设计稿）。 */
export const DUE_SOON_MS = 6 * 60 * 60 * 1000;

export function isTodo(a: MyAssignment): boolean {
  return a.status === "assigned" || a.status === "in_progress";
}

/** 还能作答：没交、没关闭、没过截止时间。 */
export function isWritable(a: MyAssignment): boolean {
  return isTodo(a) && !a.closed && !a.pastDue;
}

export function matchesFilter(a: MyAssignment, filter: AssignmentFilter): boolean {
  if (filter === "all") return true;
  if (filter === "todo") return isTodo(a);
  if (filter === "grading") return a.status === "grading";
  return a.status === "published";
}

export function countByFilter(list: readonly MyAssignment[]): Record<AssignmentFilter, number> {
  return {
    all: list.length,
    todo: list.filter(isTodo).length,
    grading: list.filter((a) => a.status === "grading").length,
    done: list.filter((a) => a.status === "published").length,
  };
}

function dueMs(a: MyAssignment): number {
  return a.dueAt ? Date.parse(a.dueAt) : Number.POSITIVE_INFINITY;
}

/** 「最近要交」：还能作答的作业里截止最早的一份（没有截止时间的排在最后）。 */
export function nearestDue(list: readonly MyAssignment[]): MyAssignment | null {
  const writable = list.filter(isWritable);
  if (writable.length === 0) return null;
  return writable.reduce((best, a) => (dueMs(a) < dueMs(best) ? a : best));
}

/**
 * 列表顺序：还能作答的（截止早的在前）→ 批改中 → 已出分 → 截止 / 关闭后没交的。
 * 同组内按截止时间、再按标题（`Intl.Collator("zh-CN")`）排，保证稳定。
 */
export function sortAssignments(list: readonly MyAssignment[]): MyAssignment[] {
  const collator = new Intl.Collator("zh-CN");
  const rank = (a: MyAssignment) => (isWritable(a) ? 0 : a.status === "grading" ? 1 : a.status === "published" ? 2 : 3);
  return [...list].sort((a, b) => rank(a) - rank(b) || dueMs(a) - dueMs(b) || collator.compare(a.title, b.title));
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatClockTime(date: Date): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** 「今天 21:00」「明天 18:00」「9月30日 18:00」（本机时区）。 */
export function formatDayTime(iso: string, now: Date): string {
  const date = new Date(iso);
  const days = Math.round((startOfDay(date) - startOfDay(now)) / 86_400_000);
  const time = formatClockTime(date);
  if (days === 0) return `今天 ${time}`;
  if (days === 1) return `明天 ${time}`;
  if (days === -1) return `昨天 ${time}`;
  const sameYear = date.getFullYear() === now.getFullYear();
  return `${sameYear ? "" : `${date.getFullYear()}年`}${date.getMonth() + 1}月${date.getDate()}日 ${time}`;
}

/** 剩余时间：「还剩 5 小时 12 分」「还剩 40 分」「还剩 3 天」；已过返回 null。 */
export function formatRemaining(ms: number): string | null {
  if (ms <= 0) return null;
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `还剩 ${Math.max(1, minutes)} 分`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `还剩 ${hours} 小时 ${minutes % 60} 分`;
  return `还剩 ${Math.floor(hours / 24)} 天`;
}

export function isDueSoon(a: MyAssignment, now: Date): boolean {
  if (!a.dueAt || !isWritable(a)) return false;
  const left = Date.parse(a.dueAt) - now.getTime();
  return left > 0 && left < DUE_SOON_MS;
}

/** 分数显示：整数不带小数，0.5 步长保留一位。 */
export function formatScore(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1).replace(/\.0$/, "");
}

export function greeting(now: Date): string {
  const hour = now.getHours();
  if (hour < 5) return "夜深了";
  if (hour < 11) return "上午好";
  if (hour < 13) return "中午好";
  if (hour < 18) return "下午好";
  return "晚上好";
}

const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];

export function formatToday(now: Date): string {
  return `${now.getMonth() + 1} 月 ${now.getDate()} 日 · 星期${WEEKDAYS[now.getDay()]}`;
}
