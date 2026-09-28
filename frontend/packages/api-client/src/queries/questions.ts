/**
 * 09c §7.9：题库就地编辑要一道题的完整字段（`GET /questions/{id}`）。审核台一次取整份文档，不用这个。
 *
 * 写路径不在这里：`PATCH /questions/{id}` 用审核台的 `patchQuestion`，标签用 `tags.ts` 的 `putQuestionTags`。
 */
import { useQuery } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetchJson } from "../http";
import { qk } from "./keys";

export type QuestionDetail = components["schemas"]["QuestionOut"];

export async function fetchQuestion(questionId: string, signal?: AbortSignal): Promise<QuestionDetail> {
  return apiFetchJson<QuestionDetail>(`/questions/${encodeURIComponent(questionId)}`, { signal });
}

/** `useQuestion` 的查询配置（单独导出给测试：不挂 React 也能验证 key 与 `enabled`）。 */
export function questionQueryOptions(questionId: string | null) {
  return {
    queryKey: qk.question(questionId ?? ""),
    queryFn: ({ signal }: { signal?: AbortSignal }) => fetchQuestion(questionId as string, signal),
    enabled: Boolean(questionId),
  };
}

export function useQuestion(questionId: string | null) {
  return useQuery(questionQueryOptions(questionId));
}
