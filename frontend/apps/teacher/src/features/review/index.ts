/**
 * `features/review` 的公开入口 —— T18 收口。
 *
 * 与 `features/upload/index.ts` 不同，这里**刻意只汇出容器与路由常量**：
 * T15~T17 的组件（`PageStage`/`BoxOverlay`/`QuestionEditor`/`AssetGallery`/`QuestionList`/
 * `ReviewStatusBar`/`DiffPanel`/`CropPreview`/`ReviewReadinessBanner`）都是 props-in /
 * callbacks-out 的内部实现，跨 feature 直接按路径 import 会绕开容器的状态编排（谁持 reducer、
 * 谁负责落库只有这里说了算）。要用它们的只有 `ReviewPage` 自己。
 *
 * 11/12 阶段（题库、组卷）需要的是「跳到某份试卷的审核台」，那就是 `reviewRoutePath(id)`，
 * 不是这些组件。
 */

/** 审核台的路由模板——`App.tsx` 注册、别处拼跳转链接都用它，避免路径字符串散落多处。 */
export const REVIEW_ROUTE_PATH = "/documents/:documentId/review";

/** 拼一条具体的审核台地址（如 `/documents/abc/review`）。 */
export function reviewRoutePath(documentId: string): string {
  return `/documents/${encodeURIComponent(documentId)}/review`;
}

export { ReviewPage, type ReviewPageProps } from "./ReviewPage";
