/**
 * 题库批量移动 / 删除（docs/rebuild/11 §4.1，R19）：
 *
 *   `moveQuestionsToFolder()` → POST /questions/batch-move    {ids[1..500], folderId: uuid|null}  → {moved, folderId}
 *   `batchDeleteQuestions()`  → POST /questions/batch-delete  {ids[1..500]}                        → {deleted, fileCleanupFailures}
 *
 * **`folderId` 必填**（`null` = 移到未分类，不是「不动」——批量移动没有「缺省」这一档，与
 * `questionFolders.ts` 的 PATCH 不同）。两个端点都按 R19 把每个 id 展开成它所在的整组（不在合并
 * 组里就是它自己）再落库，回执里的 `moved`/`deleted` 是展开后的题数，不是请求 `ids` 的个数。
 *
 * 两个 mutation 都失效 `["bank"]`（`bank.ts` 的 `invalidateBank`，题库卡片/计数变了）与
 * `qk.questions()`（各题详情的公共前缀，与 `questionMerge.ts` 同一口径）——`useDeleteQuestions`
 * 另外还失效 `qk.documents()`：批量删除会把整个合并组摘掉，跨了文档（final-review-C M3，
 * `invalidateAfterDeleteQuestions`）；批量移动不删题，不需要这一条。
 *
 * 类型一律从生成的 `components["schemas"]` 取（frontend/CLAUDE.md 硬规则），不手抄。
 */
import { useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetchJson, jsonRequest } from "../http";
import { invalidateBank } from "./bank";
import { qk } from "./keys";

export type MoveQuestionsRequest = components["schemas"]["MoveQuestionsRequest"];
export type MoveQuestionsResult = components["schemas"]["MoveQuestionsResult"];
export type BatchDeleteQuestionsRequest = components["schemas"]["BatchDeleteQuestionsRequest"];
export type BatchDeleteResult = components["schemas"]["BatchDeleteResult"];

/** 批量移动到文件夹（`folderId: null` 落到未分类，原样进请求体，不是「不动」）。 */
export async function moveQuestionsToFolder(body: MoveQuestionsRequest): Promise<MoveQuestionsResult> {
  return apiFetchJson<MoveQuestionsResult>("/questions/batch-move", jsonRequest(body, "POST"));
}

/** 批量删除（被组卷/作业引用则整批 409 `question_referenced`，不静默摘掉几道）。 */
export async function batchDeleteQuestions(body: BatchDeleteQuestionsRequest): Promise<BatchDeleteResult> {
  return apiFetchJson<BatchDeleteResult>("/questions/batch-delete", jsonRequest(body, "POST"));
}

/**
 * 两个 mutation 共用的失效目标：`["bank"]`（题库卡片/计数）+ `qk.questions()`（各题详情前缀）。
 * 导出成纯函数（不是局部 hook）是为了能用真 `QueryClient` + `vi.spyOn` 直接单测——`useMutation`/
 * `useQueryClient` 本身是 React hook，脱离渲染调不动，若只内联在 hook 里就测不到失效调用本身
 * （照 `bank.ts` 的 `invalidateBank` 同一取舍）。
 */
export function invalidateBankAndQuestions(queryClient: QueryClient): void {
  invalidateBank(queryClient);
  void queryClient.invalidateQueries({ queryKey: qk.questions() });
}

/** `mutate({ ids, folderId })`。 */
export function useMoveQuestions() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: MoveQuestionsRequest) => moveQuestionsToFolder(body),
    onSuccess: () => invalidateBankAndQuestions(queryClient),
  });
}

/**
 * `useDeleteQuestions` 专属的失效目标：在 `invalidateBankAndQuestions` 之外再失效 `qk.documents()`
 * （final-review-C M3）。批量删除会把整个合并组从题库里摘掉（R19），10f 的合并 mutation 已经因为
 * 「合并组跨文档」而失效 `qk.documents()`——批量删除同样跨文档，却漏了这一条：一份 30 s
 * `staleTime` 内取到的审核组合（`qk.documentReview`，前缀是 `qk.documents()`）会继续显示这些
 * 已经被删掉的题，编辑其中一题还会 404。批量移动不删题，不受影响，不需要这一条。
 */
export function invalidateAfterDeleteQuestions(queryClient: QueryClient): void {
  invalidateBankAndQuestions(queryClient);
  void queryClient.invalidateQueries({ queryKey: qk.documents() });
}

/** `mutate({ ids })`。 */
export function useDeleteQuestions() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: BatchDeleteQuestionsRequest) => batchDeleteQuestions(body),
    onSuccess: () => invalidateAfterDeleteQuestions(queryClient),
  });
}
