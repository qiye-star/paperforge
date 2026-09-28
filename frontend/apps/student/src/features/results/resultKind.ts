/**
 * 成绩与练习共用的纯函数：结果分类、分数 / 日期格式化。
 *
 * 结果三色（学生端设计稿「设计语言」）：做对 = 绿（--success）、部分得分 = 天青（--c-sky）、没掌握 = 琥珀虚线
 * （--notice）。学生端不用朱红。
 */

/** 与后端 `MISTAKE_RATE_THRESHOLD = 0.6` 同一口径：得分率 < 0.6 算「还没掌握」（也是自动入错题本的线）。 */
export const MISTAKE_RATE = 0.6;

export type ResultKind = "right" | "part" | "miss";

export function resultKind(score: number | null, max: number): ResultKind {
  if (score === null) return "miss";
  if (max <= 0 || score >= max) return "right";
  return score / max >= MISTAKE_RATE ? "part" : "miss";
}

export function countKinds(kinds: readonly ResultKind[]): Record<ResultKind, number> {
  const out: Record<ResultKind, number> = { right: 0, part: 0, miss: 0 };
  for (const kind of kinds) out[kind] += 1;
  return out;
}

/** 分值是 0.5 的整数倍（总分可能两位小数）：整数不带小数点，其余最多两位。 */
export function formatScore(value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(value)) return "—";
  return String(Math.round(value * 100) / 100);
}

/** 「9 月 22 日」。解析失败返回空串。 */
export function formatDay(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

export const KIND_LABEL: Record<ResultKind, string> = { right: "做对了", part: "部分得分", miss: "还没掌握" };

/** 标准答案里选择题的键：「A、C」「AC」「A,C」都拆成单个大写字母。只给选择题用。 */
export function answerKeys(answer: string | null | undefined, type: string): string[] {
  if (!answer || (type !== "single" && type !== "multiple")) return [];
  const letters = answer.toUpperCase().match(/[A-Z]/g);
  return letters ? [...new Set(letters)] : [];
}
