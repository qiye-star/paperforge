/**
 * 审核台的地址 —— `App.tsx` 注册路由、别处拼跳转链接、审核台自己读深链参数都用这里，避免路径字符串散落多处。
 *
 * 单独一个模块（而不是写在 `index.ts` 里）：审核台内部的组件（「另见」的来源链接）也要拼地址，从 `index.ts`
 * 引会绕一圈回到 `ReviewPage` 自己。`index.ts` 原样转出这几个名字。
 */

/** 审核台的路由模板。 */
export const REVIEW_ROUTE_PATH = "/documents/:documentId/review";

/**
 * 深链参数（10f §五）：`/documents/{id}/review?question={questionId}` 打开即选中该题并滚到它；这份文档里没有这道题
 * 就忽略。
 */
export const REVIEW_QUESTION_PARAM = "question";

/** 拼一条具体的审核台地址（如 `/documents/abc/review`）。 */
export function reviewRoutePath(documentId: string): string {
  return `/documents/${encodeURIComponent(documentId)}/review`;
}

/** 打开某份原卷的审核台并定位到其中一道题（题目来源、「另见」都走它）。 */
export function reviewQuestionPath(documentId: string, questionId: string): string {
  return `${reviewRoutePath(documentId)}?${REVIEW_QUESTION_PARAM}=${encodeURIComponent(questionId)}`;
}
