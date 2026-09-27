/**
 * 同一道题合并显示的写路径（docs/rebuild/10f §4.4、§4.5，决策 42）——审核台的「不是同一道题 / 拆开 / 设为主版本」，
 * 11 阶段题库卡片上的「拆开」「设为主版本」也用这两个：
 *
 *   `optOutQuestionMerge()`  → POST /questions/{id}/merge/opt-out → QuestionOut
 *   `setQuestionMergeMain()` → POST /questions/{id}/merge/main    → QuestionOut
 *
 * 读路径没有单独的端点：每道题的 `sources` / `merge` / `mergeOptOut` 随 `QuestionOut` 下发，审核组合里的题另有
 * `mergeTarget`（还没入库、入库后会并进去的那道题）。
 *
 * 服务端规则（写在这里，调用方不必再猜）：
 * - `opt-out` 置 `merge_opt_out`（**以后不再自动合并，没有撤销端点**）；题在组里就离组，拆开的是主版本时剩下的几份按
 *   规则选出新主版本，组里不足 2 道就解散。入库前的「不是同一道题」与入库后的「拆开」是同一个端点。**幂等**，所以
 *   带 `idempotent: true`（`http.ts` 只对声明了幂等的 POST 自动重试）。
 * - `main` 设为主版本并钉住（`pinned`，之后新来的一份不再自动换）；原主版本的文件夹与教师标签转过来。题不在组里 →
 *   409 `conflict`（业务代码只按 `code` 分支）。不声明幂等，不自动重试。
 *
 * 两个 mutation 都失效 `qk.documents()` 与 `qk.questions()`：合并组跨文档（同一份文档的题永不合并），这一次改动会让
 * **本卷**审核组合（`mergeTarget`/`merge`，活跃，立即重取）和**同组其他来源所在文档**的审核组合（多半不活跃，只标旧，
 * 从「另见」点过去时重取）一起变；题库卡片数与各题详情同理。调用方先拿回执把本地状态改对，重取只是兜底。
 *
 * **docs/rebuild/11**：题库卡片上也挂了这两个操作（拆开 / 设为主版本），卡片数与分面会变，追加失效 `["bank"]`
 * （`bank.ts` 的 `invalidateBank`）——只追加，不动上面这段 10f 就定下的失效行为。
 *
 * 类型一律从生成的 `components["schemas"]` 取（frontend/CLAUDE.md 硬规则），不手抄。
 */
import { useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetchJson } from "../http";
import { invalidateBank } from "./bank";
import { qk } from "./keys";

export type QuestionOut = components["schemas"]["QuestionOut"];
/**
 * 题目的一个来源（哪份文档、哪一节、第几题、什么时候上传）。11 阶段把题库筛选里的「来源」选项改名为
 * `BankSourceDocumentOut`（R24）之后，这个模型回到短名。
 */
export type QuestionSourceOut = components["schemas"]["QuestionSourceOut"];
export type QuestionMergeOut = components["schemas"]["QuestionMergeOut"];
export type MergeTargetOut = components["schemas"]["MergeTargetOut"];

function questionMergePath(questionId: string, action: "opt-out" | "main"): string {
  return `/questions/${encodeURIComponent(questionId)}/merge/${action}`;
}

/** 「不是同一道题」（入库前）/「拆开」（入库后）：以后不再自动合并，在组里就离组。幂等。 */
export async function optOutQuestionMerge(questionId: string): Promise<QuestionOut> {
  return apiFetchJson<QuestionOut>(questionMergePath(questionId, "opt-out"), { method: "POST", idempotent: true });
}

/** 「设为主版本」：题库卡片、组卷、变式改用这一份，之后不再自动换。不在组里 → 409 `conflict`。 */
export async function setQuestionMergeMain(questionId: string): Promise<QuestionOut> {
  return apiFetchJson<QuestionOut>(questionMergePath(questionId, "main"), { method: "POST" });
}

/**
 * 两个 mutation 共用的失效目标：`qk.documents()` + `qk.questions()`（10f 就定下的）+ `["bank"]`
 * （11 阶段追加）。导出成纯函数（不是局部 hook）是为了能用真 `QueryClient` + `vi.spyOn` 直接单测——
 * `useMutation`/`useQueryClient` 本身是 React hook，脱离渲染调不动，若只内联在 hook 里就测不到
 * 失效调用本身（照 `bank.ts` 的 `invalidateBank` 同一取舍）。
 */
export function invalidateQuestionMergeCaches(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: qk.documents() });
  void queryClient.invalidateQueries({ queryKey: qk.questions() });
  invalidateBank(queryClient);
}

function useInvalidateQuestionMerge() {
  const queryClient = useQueryClient();
  return () => invalidateQuestionMergeCaches(queryClient);
}

/** `mutate(questionId)`。 */
export function useOptOutQuestionMerge() {
  const invalidate = useInvalidateQuestionMerge();
  return useMutation({
    mutationFn: (questionId: string) => optOutQuestionMerge(questionId),
    onSuccess: invalidate,
  });
}

/** `mutate(questionId)`。 */
export function useSetQuestionMergeMain() {
  const invalidate = useInvalidateQuestionMerge();
  return useMutation({
    mutationFn: (questionId: string) => setQuestionMergeMain(questionId),
    onSuccess: invalidate,
  });
}
