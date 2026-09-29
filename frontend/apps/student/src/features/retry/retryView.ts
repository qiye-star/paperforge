/**
 * 作业重练页的纯展示规则（docs/plan/13c）：策略与锁定原因的说法、记录行文案。不碰 React，便于单测。
 */
import type { MyRetries } from "@jianti/api-client";

export type RetryReason = NonNullable<MyRetries["reason"]>;
export type RetryAttempt = MyRetries["attempts"][number];

export const REVEAL_LABEL: Record<MyRetries["settings"]["reveal"], string> = {
  after_submit: "交卷之后立刻",
  after_due: "截止时间过后",
  after_published: "老师发布成绩之后",
};

export const QUESTION_MODE_LABEL: Record<MyRetries["settings"]["questionMode"], string> = {
  original: "原来的题",
  swap: "换一批相似的题",
};

/** 「10月8日 18:30」——不依赖运行环境的 Intl 细节，自己拼。 */
export function formatMoment(iso: string): string {
  const date = new Date(iso);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getMonth() + 1}月${date.getDate()}日 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 锁着时给学生看的话。 */
export function lockedMessage(reason: RetryReason, revealAt: string | null): { title: string; detail: string } {
  switch (reason) {
    case "disabled":
      return { title: "老师没有开放这份作业的重练", detail: "想再练的话，可以去「自主练习」或「错题本」。" };
    case "not_submitted":
      return { title: "先把这份作业交上去", detail: "交卷之后、答案公布了，就可以重复练习。" };
    case "not_revealed":
      return {
        title: "答案还没公布，先等一等",
        detail: revealAt ? `预计 ${formatMoment(revealAt)} 起可以重练。` : "老师发布成绩之后就可以重练。",
      };
  }
}

/** 历次重练里最近的一次没做完的（有就该「继续」而不是「开始新的一次」）。 */
export function openAttempt(attempts: readonly RetryAttempt[]): RetryAttempt | null {
  return attempts.find((attempt) => attempt.finishedAt === null) ?? null;
}

/** 第几次（最近的在前，序号从总数往下数）。 */
export function attemptNumber(total: number, index: number): number {
  return total - index;
}
