/** 题库里显示题干用的小工具（题卡与变式对话框的原题预览共用）。 */

/** 旧 `lib/question-text.js::stripLeadingQuestionNumber` 的通用版正则（brief 给定，不再按具体题号做参数化）。 */
const LEADING_QUESTION_NUMBER = /^\s*\d+\s*[.．、。](?!\d)/;

/** 去掉题干开头的题号（「3.」「12、」）。 */
export function stripLeadingQuestionNumber(stem: string): string {
  return stem.replace(LEADING_QUESTION_NUMBER, "").trimStart();
}
