/**
 * 作业列表 / 布置对话框共用的纯函数（docs/plan/13 Task 14）：错误文案、作答方式中文名、截止时间格式、计数口径。
 *
 * - 错误只按 `ApiError.code` 分支（frontend/CLAUDE.md 硬规则），不匹配 `detail` 文案；唯一透传 `detail` 的是
 *   「其余 validation_failed」——服务端按字段写了人话，那是展示不是分支（照 `papers/paperErrors.ts`）。
 * - 计数口径（R31）：全客观题的作业交卷后直接是 `reviewed`，不经过 `ai_graded`。所以「待复核」只认服务端的
 *   `counts.toReview`（= `ai_graded`），**不**拿「已交 − 已复核」之类去推；「已交」= 批改中 + 待复核 + 已复核 + 已发布。
 */
import { ApiError, type AssignmentSummary } from "@jianti/api-client";

export type AnswerMode = AssignmentSummary["answerMode"];
export type AssignmentCounts = AssignmentSummary["counts"];

export const ANSWER_MODE_LABELS: Readonly<Record<AnswerMode, string>> = {
  online: "在线作答",
  photo: "拍照上传",
  both: "在线 + 拍照",
};

/** 服务端 `AssignmentCreateIn.title`：1~120 字；`classIds`：1~20 个。 */
export const ASSIGNMENT_TITLE_MAX = 120;
export const ASSIGNMENT_CLASS_MAX = 20;

export const MISSING_ANSWERS_CODE = "assignment_missing_answers";

const FIXED_MESSAGES: Readonly<Record<string, string>> = {
  not_found: "作业或所选班级不存在，或你已不再任教该班级，请刷新后重试",
  assignment_code_exhausted: "暂时没能生成作业码，请稍后重试",
};

export function describeAssignmentError(err: unknown): string {
  if (!(err instanceof ApiError)) return "网络异常，请稍后重试";
  const fixed = FIXED_MESSAGES[err.code];
  if (fixed) return fixed;
  if (err.code === "validation_failed") return err.detail || "输入不合法";
  return `操作失败（${err.code}）`;
}

/** 服务端 409 `assignment_missing_answers` 的 `extra.missingAnswerCount`；不是这个错误或字段缺失时返回 `null`。 */
export function missingAnswersFromError(err: unknown): number | null {
  if (!(err instanceof ApiError) || err.code !== MISSING_ANSWERS_CODE) return null;
  const count = err.extra.missingAnswerCount;
  return typeof count === "number" && Number.isFinite(count) ? count : 0;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** 截止时间：「M月D日 HH:mm」，跨年时带年份；没有截止时间显示「不限」。 */
export function formatDueAt(iso: string | null, now: Date = new Date()): string {
  if (!iso) return "不限";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "不限";
  const prefix = date.getFullYear() === now.getFullYear() ? "" : `${date.getFullYear()}年`;
  return `${prefix}${date.getMonth() + 1}月${date.getDate()}日 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** `<input type="datetime-local">` 的本地时间值 → 带时区的 ISO（服务端 `AwareDatetime`）；空串 → `null`。 */
export function dueInputToIso(value: string): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** 已交份数：批改中 + 待复核 + 已复核 + 已发布（R31 下全客观题交卷直接落在「已复核」）。 */
export function submittedCount(counts: AssignmentCounts): number {
  return counts.grading + counts.toReview + counts.reviewed + counts.published;
}

/** 应交份数：以上 + 未开始 + 作答中。 */
export function assignedCount(counts: AssignmentCounts): number {
  return submittedCount(counts) + counts.assigned + counts.inProgress;
}
