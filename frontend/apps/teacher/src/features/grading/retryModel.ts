/**
 * 交后重练的纯展示规则（docs/plan/13c）：设置项的选项与文案、成绩的说法。不碰 React，便于单测。
 */
import type { AssignmentSummary, RetryStudentRow } from "@jianti/api-client";

export type RetryReveal = AssignmentSummary["retryReveal"];
export type RetryMode = AssignmentSummary["retryQuestionMode"];
type Score = NonNullable<RetryStudentRow["latest"]>;

export const RETRY_REVEAL_LABELS: Readonly<Record<RetryReveal, string>> = {
  after_submit: "交卷后立刻",
  after_due: "截止时间过后",
  after_published: "发布成绩后",
};

export const RETRY_MODE_LABELS: Readonly<Record<RetryMode, string>> = {
  original: "原题",
  swap: "换题",
};

export const RETRY_REVEAL_OPTIONS = (Object.keys(RETRY_REVEAL_LABELS) as RetryReveal[]).map((value) => ({
  value,
  label: RETRY_REVEAL_LABELS[value],
}));

export const RETRY_MODE_OPTIONS = (Object.keys(RETRY_MODE_LABELS) as RetryMode[]).map((value) => ({
  value,
  label: RETRY_MODE_LABELS[value],
}));

/** 「答对 3 / 4」；没有记录显示「—」。 */
export function formatRetryScore(score: Score | null | undefined): string {
  return score ? `答对 ${score.correct} / ${score.total}` : "—";
}
