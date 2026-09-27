// 题号、分值文案、板块标题/分值说明（docs/rebuild/12 §4.4，R5/R6）。

import type { PaperStyle } from "./paper-style";

const chineseDigits = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];

/** 照搬 `PaperPrintable.tsx:9-14`：< 100 用中文数字，否则退化成阿拉伯数字。 */
export function chineseNumber(value: number): string {
  if (value < 10) return chineseDigits[value]!;
  if (value < 20) return `十${value % 10 ? chineseDigits[value % 10]! : ""}`;
  if (value < 100) return `${chineseDigits[Math.floor(value / 10)]!}十${value % 10 ? chineseDigits[value % 10]! : ""}`;
  return String(value);
}

export function formatQuestionNumber(n: number, style: PaperStyle["questionNumberStyle"]): string {
  if (style === "parenthesized") return `（${n}）`;
  if (style === "chinese") return `${chineseNumber(n)}、`;
  return `${n}.`;
}

/** 去掉多余的 `.0`：2 → "2"，2.5 → "2.5"。用 `toFixed(1)` 先钳住浮点噪声，再判断要不要去尾。 */
export function formatScore(score: number): string {
  const fixed = score.toFixed(1);
  return fixed.endsWith(".0") ? fixed.slice(0, -2) : fixed;
}

/** `{中文序号}、{title}`。`index` 是非空板块间从 0 开始连续编的序号。 */
export function sectionHeading(index: number, title: string): string {
  return `${chineseNumber(index + 1)}、${title}`;
}

/** R5：分值全相同 →「本大题共 N 小题，每小题 X 分，共 Y 分」；否则 →「本大题共 N 小题，共 Y 分」。
 * 总分按「分 × 2 的整数」累加再除以 2，避免浮点误差。 */
export function sectionScoreDetail(scores: number[]): string {
  const count = scores.length;
  const totalX2 = scores.reduce((acc, s) => acc + Math.round(s * 2), 0);
  const total = totalX2 / 2;
  const allSame = count > 0 && scores.every((s) => s === scores[0]);
  if (allSame) {
    return `（本大题共 ${count} 小题，每小题 ${formatScore(scores[0]!)} 分，共 ${formatScore(total)} 分）`;
  }
  return `（本大题共 ${count} 小题，共 ${formatScore(total)} 分）`;
}
