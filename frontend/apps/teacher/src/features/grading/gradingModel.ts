/**
 * 批改台与班级报表的纯函数（docs/plan/13 Task 15/16）：文案、分数格式、筛选、发布预估、报表排序、题库链接、错误文案。
 * 零 IO、零 React——组件与 DOM 测试共用这一份口径。
 *
 * 界面文案一律「自动给分」「评语」，不出现「AI」（09b 增补）；代码标识符沿用契约里的 `ai*` 字段名。
 */
import { ApiError } from "@jianti/api-client";
import type {
  AssignmentDetail,
  AssignmentReport,
  QuestionAnswers,
  ScoreResult,
  SubmissionRow,
} from "@jianti/api-client";

import { toSearchParams } from "../bank/bankFilters";

export type GradingView = "questions" | "students" | "report" | "retries";
export type AnswerFilter = "all" | "pending" | "confirmed";
export type AssignmentItem = AssignmentDetail["items"][number];
export type AnswerRow = QuestionAnswers["answers"][number];
export type SubmissionStatus = SubmissionRow["status"];

export const GRADING_VIEWS: readonly GradingView[] = ["questions", "students", "report", "retries"];

/** 薄弱题 / 薄弱学生阈值（< 0.7，计划「全局约束」与旧 `lib/assignment-analytics.ts:42` 一致）。 */
export const WEAK_RATE_THRESHOLD = 0.7;
/** 教师调分步长。 */
export const SCORE_STEP = 0.5;
/** 还没交的提交状态。 */
const NOT_SUBMITTED: ReadonlySet<SubmissionStatus> = new Set(["assigned", "in_progress"]);

export function parseView(raw: string | null): GradingView {
  return raw !== null && (GRADING_VIEWS as readonly string[]).includes(raw) ? (raw as GradingView) : "questions";
}

export const ASSIGNMENT_STATUS_LABELS: Readonly<Record<AssignmentDetail["status"], string>> = {
  draft: "草稿",
  active: "进行中",
  closed: "已关闭",
};

export const SUBMISSION_STATUS_LABELS: Readonly<Record<SubmissionStatus, string>> = {
  assigned: "未开始",
  in_progress: "作答中",
  submitted: "已提交",
  ai_grading: "自动给分中",
  ai_graded: "待复核",
  reviewed: "已复核",
  published: "已发布",
};

export const QUESTION_TYPE_LABELS: Readonly<Record<AssignmentItem["snapshot"]["type"], string>> = {
  single: "单选题",
  multiple: "多选题",
  fill: "填空题",
  answer: "解答题",
};

/** 分数显示：整数不带小数，半分带一位（`7.5`）；`null` 显示「—」。 */
export function formatScore(value: number | null | undefined): string {
  if (value === null || value === undefined) return "—";
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

/** 得分率：`null` =「暂无数据」（R33：没有已评提交），其余四舍五入到整数百分比。 */
export function formatRate(rate: number | null | undefined): string {
  if (rate === null || rate === undefined) return "暂无数据";
  return `${Math.round(rate * 100)}%`;
}

export function isWeakRate(rate: number | null | undefined): boolean {
  return rate !== null && rate !== undefined && rate < WEAK_RATE_THRESHOLD;
}

/** 教师输入的分数：必须是 0~满分、0.5 的整数倍，否则返回提示文案。 */
export function validateScoreInput(raw: string, maxScore: number): { score: number } | { error: string } {
  const trimmed = raw.trim();
  if (trimmed === "") return { error: "请输入分数" };
  const value = Number(trimmed);
  if (!Number.isFinite(value)) return { error: "请输入数字" };
  if (value < 0 || value > maxScore) return { error: `分数应在 0～${formatScore(maxScore)} 之间` };
  if (Math.round(value / SCORE_STEP) * SCORE_STEP !== value) return { error: "分数须是 0.5 的整数倍" };
  return { score: value };
}

/** 这一份作答还要老师处理吗（`needsReview` = 还没分或还没确认，契约 §4.1）。 */
export function needsTeacher(score: ScoreResult): boolean {
  return score.needsReview;
}

/** 给分栏的状态词。 */
export function scoreStateLabel(score: ScoreResult, submitted = true): string {
  if (!submitted) return "未交";
  if (score.needsReview) return score.score === null ? "待打分" : "待复核";
  if (score.gradedBy === "teacher") return "已改分";
  if (score.gradedBy === "auto") return "自动判分";
  return "已采纳";
}

/**
 * 这一份作答算不算「待复核」：还没交（未开始 / 作答中）的一律不算——学生没交，老师没有要处理的事，
 * 不能亮朱红红圈（决策 46：红圈只表示「需要老师处理」）。已交之后才看 `needsReview`。
 */
export function isPendingRow(row: AnswerRow): boolean {
  return !NOT_SUBMITTED.has(row.status) && row.score.needsReview;
}

/** 按学生视图一行的待复核数：没交的提交按 0 算（后端 `pendingCount` 把未交提交的空分也数进去了）。 */
export function rowPendingCount(row: SubmissionRow): number {
  return NOT_SUBMITTED.has(row.status) ? 0 : row.pendingCount;
}

/** 这一份提交交了没有（未开始 / 作答中 = 没交）。 */
export function isSubmittedStatus(status: SubmissionStatus): boolean {
  return !NOT_SUBMITTED.has(status);
}

/** 按题目视图的筛选：待复核 = 已交且 `needsReview`；已确认 = 已交且不需要处理；全部含未交的（显示「未交」）。 */
export function filterAnswers(answers: readonly AnswerRow[], filter: AnswerFilter): AnswerRow[] {
  if (filter === "pending") return answers.filter(isPendingRow);
  if (filter === "confirmed") return answers.filter((row) => !NOT_SUBMITTED.has(row.status) && !row.score.needsReview);
  return [...answers];
}

export function pendingCount(answers: readonly AnswerRow[]): number {
  return answers.filter(isPendingRow).length;
}

/** 整题一键采纳能采纳多少份：有自动给分、还没确认的。 */
export function adoptableCount(answers: readonly AnswerRow[]): number {
  return answers.filter((row) => row.score.aiScore !== null && !row.score.confirmed).length;
}

/** 还没交卷的状态（按题目视图里不出现，发布预估里既不发布也不算跳过）。 */

/**
 * 批量发布的预估：将发布 = `reviewed`；跳过 = 已交卷但还没复核完（`submitted`/`ai_grading`/`ai_graded`）。
 * 服务端缺省范围就是任教班级里的全部 `reviewed`（契约 `publishAssignment`），这里只是提前把数字告诉老师。
 */
export function publishPlan(rows: readonly SubmissionRow[]): { publish: number; skip: number } {
  let publish = 0;
  let skip = 0;
  for (const row of rows) {
    if (row.status === "reviewed") publish += 1;
    else if (row.status !== "published" && !NOT_SUBMITTED.has(row.status)) skip += 1;
  }
  return { publish, skip };
}

export function submittedCount(rows: readonly SubmissionRow[]): number {
  return rows.filter((row) => !NOT_SUBMITTED.has(row.status)).length;
}

/**
 * 还能「重新自动给分」的失败提交：后端只允许 run 失败且提交仍处于 `ai_graded` 时重试
 * （`backend/.../teaching/review_repository.py::retry_grading`，其余状态 409）。已复核 / 已发布的失败提交老师已经处理过，
 * 不再出现在失败提示与重试按钮里。
 */
export function isRetryableFailure(row: Pick<SubmissionRow, "gradingFailed" | "status">): boolean {
  return row.gradingFailed && row.status === "ai_graded";
}

export function retryableSubmissions(rows: readonly SubmissionRow[]): SubmissionRow[] {
  return rows.filter(isRetryableFailure);
}

/** 可以「驳回全部自动给分」的提交：已交、未发布、还有待复核的题。 */
export function rejectableSubmissions(rows: readonly SubmissionRow[]): SubmissionRow[] {
  return rows.filter((row) => row.status === "ai_graded" && row.pendingCount > 0);
}

const zhCollator = new Intl.Collator("zh-CN");

/** 每生得分率：高在前；同分按姓名 `Intl.Collator("zh-CN")`（计划 Task 16：不用默认参数的 localeCompare）。 */
export function sortReportStudents(students: AssignmentReport["students"]): AssignmentReport["students"] {
  return [...students].sort((a, b) => b.rate - a.rate || zhCollator.compare(a.name, b.name));
}

/** 学生列表（按学生视图）：待复核多的在前，再按学号。 */
export function sortSubmissionRows(rows: readonly SubmissionRow[]): SubmissionRow[] {
  return [...rows].sort(
    (a, b) => rowPendingCount(b) - rowPendingCount(a) || zhCollator.compare(a.student.studentNo, b.student.studentNo),
  );
}

/**
 * 学生列表分三组：待批改（已交、未发布；待复核多的在前）→ 已批改（已发布，按学号，等着复查）→
 * 未提交（没交的，没有可批的东西，按学号放最后）。
 */
export function splitSubmissionRows(rows: readonly SubmissionRow[]): {
  todo: SubmissionRow[];
  done: SubmissionRow[];
  unsubmitted: SubmissionRow[];
} {
  const byNo = (a: SubmissionRow, b: SubmissionRow) => zhCollator.compare(a.student.studentNo, b.student.studentNo);
  return {
    todo: sortSubmissionRows(rows.filter((row) => isSubmittedStatus(row.status) && row.status !== "published")),
    done: rows.filter((row) => row.status === "published").sort(byNo),
    unsubmitted: rows.filter((row) => !isSubmittedStatus(row.status)).sort(byNo),
  };
}

/** 知识点「去题库找题」：11 阶段 `/bank` 的标签参数名是 `tag`（`bankFilters.ts::parseBankUrl`）。 */
export function bankLinkForTag(tag: string): string {
  return `/bank?${toSearchParams({ q: "", tag, page: 1, view: "list" }).toString()}`;
}

const FIXED_ERRORS: Readonly<Record<string, string>> = {
  assignment_closed: "作业已关闭，不能再改分、采纳或写评语",
  resource_not_writable: "当前状态不能执行这个操作，请刷新后再试",
  not_found: "这份作业或提交不存在，或不在你任教的班级",
};

/** 只按 `error.code` 分支（frontend/CLAUDE.md 硬规则）。 */
/** 13 审查 I3：作业关闭后被禁用的写操作控件的 `title`（批量发布除外，R13）。 */
export const CLOSED_WRITE_HINT = "作业已关闭，重新开放后才能改分";

export function describeGradingError(error: unknown): string {
  if (!(error instanceof ApiError)) return "网络异常，请稍后重试";
  const fixed = FIXED_ERRORS[error.code];
  if (fixed) return fixed;
  if (error.code === "validation_failed") return "分数不合法，或这道题没有自动给分";
  return `操作失败（${error.code}）`;
}

/** 选择题作答的显示（`A、C`）。 */
export function formatChoiceKeys(keys: readonly string[] | null): string {
  return keys && keys.length > 0 ? keys.join("、") : "";
}

// ---------------------------------------------------------------------------
// 13 批改台追加需求：客观题折叠、分数按钮排、数字键打分
// ---------------------------------------------------------------------------

/** 选择题（单选 / 多选）：交卷时服务端已自动判分（`gradedBy: "auto"`、`needsReview: false`）。 */
export function isObjectiveType(type: AssignmentItem["snapshot"]["type"]): boolean {
  return type === "single" || type === "multiple";
}

/**
 * 这道题放不放进「需要批改」组：填空 / 解答题一律放；选择题只有出现待复核作答时才放（例如被驳回自动给分）。
 * 作答还没加载时选择题先算「已自动判分」，加载后若有待复核再挪上来。
 */
export function itemNeedsGrading(item: AssignmentItem, rows: readonly AnswerRow[] | undefined): boolean {
  if (!isObjectiveType(item.snapshot.type)) return true;
  return rows !== undefined && pendingCount(rows) > 0;
}

/** 按题目视图左栏的两组：需要批改（在上）/ 客观题 · 已自动判分（默认折叠）；组内保持题目原顺序。 */
export function groupItems(
  items: readonly AssignmentItem[],
  answersByQuestion: ReadonlyMap<string, QuestionAnswers | undefined>,
): { grading: AssignmentItem[]; objective: AssignmentItem[] } {
  const grading: AssignmentItem[] = [];
  const objective: AssignmentItem[] = [];
  for (const item of items) {
    (itemNeedsGrading(item, answersByQuestion.get(item.questionId)?.answers) ? grading : objective).push(item);
  }
  return { grading, objective };
}

/** 默认选中的题：第一道「需要批改」的题，没有就第一题。 */
export function defaultQuestionId(
  items: readonly AssignmentItem[],
  answersByQuestion: ReadonlyMap<string, QuestionAnswers | undefined>,
): string {
  return groupItems(items, answersByQuestion).grading[0]?.questionId ?? items[0]?.questionId ?? "";
}

/** 平均得分率：忽略 `null`（R33：没有已评提交），全都没有时返回 `null`。 */
export function averageRate(rates: ReadonlyArray<number | null | undefined>): number | null {
  const known = rates.filter((rate): rate is number => rate !== null && rate !== undefined);
  if (known.length === 0) return null;
  return known.reduce((sum, rate) => sum + rate, 0) / known.length;
}

/** 分数按钮排：0、1、2 … 满分的整数部分。 */
export function scoreButtonValues(maxScore: number): number[] {
  const top = Math.max(0, Math.floor(maxScore));
  return Array.from({ length: top + 1 }, (_, index) => index);
}

/** 超过 10 个按钮折成两行。 */
export const SCORE_BUTTONS_PER_ROW = 10;

/** 所选整数 + 半分开关 → 目标分数；超过满分返回 `null`（该按钮不可选）。 */
export function composeScore(integer: number, half: boolean, maxScore: number): number | null {
  const value = integer + (half ? SCORE_STEP : 0);
  return value > maxScore ? null : value;
}

/** 分数有没有半分（`7.5` → true）。 */
export function hasHalf(value: number | null | undefined): boolean {
  return value !== null && value !== undefined && !Number.isInteger(value);
}

/** 按钮上「自动给分」标记对应的分数：主观题看 `aiScore`，客观题看服务端自动判的 `score`。 */
export function autoScoreOf(score: ScoreResult): number | null {
  if (score.aiScore !== null) return score.aiScore;
  return score.gradedBy === "auto" ? score.score : null;
}

/**
 * 数字键打分的两位数规则（选定：**先按 1 再按 0，600ms 内算 10**，常见实现；不用 Shift+数字）：
 *
 * - 没有待定位时按下 d：若 d ≥ 1 且 d×10 ≤ 满分（例如满分 12 时的 1），先记为待定位，等 600ms；
 *   否则 d ≤ 满分就立即选 d，超过满分忽略。0 永远立即选。
 * - 有待定位 p 时按下 d：p×10+d ≤ 满分 → 立即选这个两位数；否则丢掉 p，把 d 当作新的一次按键处理
 *   （只落一次分，不连发两次请求）。
 * - 600ms 到了还没有第二位 → 选 p（由调用方计时后调 `flushDigit`）。
 *
 * 返回 `commit`（要选的整数，没有则 `null`）与新的待定位。半分开关在调用方叠加（`composeScore`）。
 */
export const DIGIT_CHORD_MS = 600;

export function stepDigit(
  pending: number | null,
  digit: number,
  maxScore: number,
): { commit: number | null; pending: number | null } {
  const top = Math.floor(maxScore);
  if (pending !== null) {
    const combined = pending * 10 + digit;
    if (combined <= top) return { commit: combined, pending: null };
    return stepDigit(null, digit, maxScore);
  }
  if (digit >= 1 && digit * 10 <= top) return { commit: null, pending: digit };
  if (digit <= top) return { commit: digit, pending: null };
  return { commit: null, pending: null };
}

/** 往评语里插一段常用评语：空框直接放入；已有文字时用「；」接在末尾（原文已以「；」结尾就不重复），总长不超过 1000。 */
export function appendComment(current: string, text: string): string {
  const base = current.trimEnd();
  if (base === "") return text.slice(0, 1000);
  return (base.endsWith("；") ? `${base}${text}` : `${base}；${text}`).slice(0, 1000);
}

/** 一条常用评语最长 200 字（后端 `CommentTemplateCreateIn.text` 的上限）。 */
export const COMMENT_TEMPLATE_MAX_LENGTH = 200;

const TEMPLATE_ERRORS: Readonly<Record<string, string>> = {
  duplicate_name: "已经有一条相同的常用评语",
  validation_failed: "常用评语最多 50 条，每条不超过 200 字",
  not_found: "这条常用评语已不存在，请刷新后再试",
};

/** 常用评语排序：本人的在前、内置预设在后（服务端已按此排序，这里再稳一遍）。 */
export function orderTemplates<T extends { builtin: boolean }>(items: readonly T[]): T[] {
  return [...items.filter((item) => !item.builtin), ...items.filter((item) => item.builtin)];
}

/** 常用评语的错误文案：只按 `error.code` 分支。 */
export function describeTemplateError(error: unknown): string {
  if (!(error instanceof ApiError)) return "网络异常，请稍后重试";
  return TEMPLATE_ERRORS[error.code] ?? `操作失败（${error.code}）`;
}
