/**
 * 题目可见性（阶段 14 C3/D4：共享到校本库 / 取消共享）：
 *
 *   `setQuestionsVisibility()` → POST /questions/visibility  {questionIds[1..200], visibility: "school"|"private"} → {updated, items}
 *
 * 只能动自己创建的题；服务端整批校验，任何一道不是自己的 / 不存在 → 整批 404（一道都不动），点名的题不在题库里
 * （未入库）→ 422 `question_not_in_bank`（`extra.questionIds`）。成功后失效题库总览与各题详情（同批量移动 / 删除的口径，
 * 卡片上的可见性徽标、范围计数都以重新请求的总览为准，不做本地改写）。
 *
 * 类型一律取自生成的契约。
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetchJson, jsonRequest } from "../http";
import { invalidateBankAndQuestions } from "./questionBulk";

export type SetVisibilityRequest = components["schemas"]["SetVisibilityIn"];
export type SetVisibilityResult = components["schemas"]["SetVisibilityOut"];

export async function setQuestionsVisibility(body: SetVisibilityRequest): Promise<SetVisibilityResult> {
  return apiFetchJson<SetVisibilityResult>("/questions/visibility", jsonRequest(body, "POST"));
}

/** `mutate({ questionIds, visibility })`。 */
export function useSetQuestionsVisibility() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: SetVisibilityRequest) => setQuestionsVisibility(body),
    onSuccess: () => invalidateBankAndQuestions(queryClient),
  });
}
