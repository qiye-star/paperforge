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
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetchJson, jsonRequest } from "../http";
import { qk } from "./keys";

export type TagOut = components["schemas"]["TagOut"];
export type QuestionTagsUpdateRequest = components["schemas"]["QuestionTagsUpdateRequest"];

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

export function useTags() {
  return useQuery({ queryKey: qk.tags(), queryFn: fetchTags });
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
