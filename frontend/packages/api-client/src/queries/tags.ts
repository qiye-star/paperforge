/**
 * 标签查询层（docs/plan/10 §3.6、docs/rebuild/10 §2.4c）——两个端点：
 *   `useTags()`              → GET  /tags                        （本租户已有的标签词表）
 *   `useSetQuestionTags()`   → PUT  /questions/{id}/tags          （按名字**整体替换**一题的标签）
 *
 * 审核台的标签目录 = `@jianti/domain` 的 `presetTags(subject, stage)`（按节学科推导的预设）
 * ∪ 本租户已有的标签（这一路）。`GET /tags` **不按学科/学段过滤**——它只是"这个租户用过哪些名字"
 * 的短词表；学科相关的那一半由组件用 `presetTags` 在本地推导，所以改节学科时不需要重新请求这个
 * 端点，只需重算预设侧（docs/rebuild/10 §2.4c）。
 *
 * 挂标签是**按名字**的整体替换 `PUT`（不是增量），`names` 空数组合法（= 清空）。因此两个 `use*`：
 * - 一个只读查询（目录的非预设侧）；
 * - 一个 mutation，调用方传入"本题落定后的完整名字列表"。
 *
 * 类型一律从生成的 `components["schemas"]` 取（frontend/CLAUDE.md 硬规则），不手抄。
 *
 * ## 「AI 建议」标签（docs/rebuild/10d §四）
 *
 * 识题后的分类调用把置信度 < 0.7 的标签写成**建议**（`QuestionReviewOut.tagSuggestions`），由教师
 * 采纳或忽略：
 *   `useAcceptTagSuggestion()`  → POST   /questions/{id}/tag-suggestions/{sid}/accept（挂上、来源记 manual、
 *                                 删建议；回执＝落定后的**整题**标签，同 `PUT …/tags`）
 *   `useDismissTagSuggestion()` → DELETE /questions/{id}/tag-suggestions/{sid}（只删建议，204）
 *
 * 两个 mutation 都失效 `qk.documentReview(documentId)`：建议清单只在审核组合 GET 里，重取让服务端给
 * 权威状态（审核台用 MERGE 合并，脏题保留本地版本，不打断编辑）；采纳还可能新建一个租户标签，所以
 * 同时失效 `qk.tags()`（与 `useSetQuestionTags` 一致）。调用方拿回执先把本地状态改对，重取只是兜底。
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetch, apiFetchJson, jsonRequest } from "../http";
import { qk } from "./keys";

export type TagOut = components["schemas"]["TagOut"];
export type TagSource = components["schemas"]["TagSource"];
export type TagSuggestionOut = components["schemas"]["TagSuggestionOut"];
export type QuestionTagsUpdateRequest = components["schemas"]["QuestionTagsUpdateRequest"];

function tagSuggestionPath(questionId: string, suggestionId: string): string {
  return `/questions/${encodeURIComponent(questionId)}/tag-suggestions/${encodeURIComponent(suggestionId)}`;
}

/** `GET /tags`（本租户标签词表，按名称排序）。 */
export async function fetchTags(): Promise<TagOut[]> {
  return apiFetchJson<TagOut[]>("/tags");
}

/** `PUT /questions/{id}/tags`——按名字整体替换，返回落定后的标签列表。 */
export async function putQuestionTags(
  questionId: string,
  names: readonly string[],
): Promise<TagOut[]> {
  const body: QuestionTagsUpdateRequest = { names: [...names] };
  return apiFetchJson<TagOut[]>(
    `/questions/${encodeURIComponent(questionId)}/tags`,
    jsonRequest(body, "PUT"),
  );
}

/**
 * `POST /questions/{id}/tag-suggestions/{sid}/accept`——采纳一条「AI 建议」，返回落定后的整题标签
 * （题上已有同名标签时幂等，只删建议）。
 */
export async function acceptQuestionTagSuggestion(
  questionId: string,
  suggestionId: string,
): Promise<TagOut[]> {
  return apiFetchJson<TagOut[]>(`${tagSuggestionPath(questionId, suggestionId)}/accept`, {
    method: "POST",
  });
}

/** `DELETE /questions/{id}/tag-suggestions/{sid}`——忽略一条「AI 建议」（204，不影响题上已有标签）。 */
export async function dismissQuestionTagSuggestion(
  questionId: string,
  suggestionId: string,
): Promise<void> {
  await apiFetch(tagSuggestionPath(questionId, suggestionId), { method: "DELETE" });
}

export function useTags() {
  return useQuery({ queryKey: qk.tags(), queryFn: fetchTags });
}

/** 采纳「AI 建议」：`mutate(suggestionId)`，成功回调拿到整题标签（调用方据此替换本地状态）。 */
export function useAcceptTagSuggestion(
  questionId: string | null | undefined,
  documentId: string | null | undefined,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (suggestionId: string) =>
      acceptQuestionTagSuggestion(questionId as string, suggestionId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: qk.tags() });
      if (documentId) void queryClient.invalidateQueries({ queryKey: qk.documentReview(documentId) });
    },
  });
}

/** 忽略「AI 建议」：`mutate(suggestionId)`。 */
export function useDismissTagSuggestion(
  questionId: string | null | undefined,
  documentId: string | null | undefined,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (suggestionId: string) =>
      dismissQuestionTagSuggestion(questionId as string, suggestionId),
    onSuccess: () => {
      if (documentId) void queryClient.invalidateQueries({ queryKey: qk.documentReview(documentId) });
    },
  });
}

/**
 * 按名字整体替换一题的标签。调用方在 `mutate` 前先 dispatch 本地的 `ADD_TAG`/`REMOVE_TAG`
 * （乐观更新，审核台的 reducer 是权威状态），这里只负责落库 + 失效标签词表缓存。
 */
export function useSetQuestionTags(questionId: string | null | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (names: readonly string[]) => putQuestionTags(questionId as string, names),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: qk.tags() });
    },
  });
}
