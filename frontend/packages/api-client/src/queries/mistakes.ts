/**
 * 错题本查询层（docs/rebuild/13 Task 9，契约 §4.1，`/student/mistakes`）：
 *
 *   `fetchMyMistakes(includeMastered)`/`useMyMistakes(includeMastered)` → GET  /student/mistakes?includeMastered=
 *   `removeMyMistake(questionId)`                                       → DELETE /student/mistakes/{questionId}          204，手动移除
 *   `markMistakeMastered(questionId)`                                    → POST /student/mistakes/{questionId}/mastered   手动标记已掌握
 *
 * 两个写操作都失效字面量前缀 `["student", "mistakes"]`（`qk.myMistakes(includeMastered)` 的公共
 * 前缀），一次覆盖 `includeMastered` 的两种缓存条目（部分匹配，`exact: false`）——错题本是低频小
 * 列表，不值得做逐题的乐观缓存修补。导出 `invalidateMistakes` 供 `practice.ts` 复用（练习提交会
 * 让错题入本/移出，见 R15），照 `bank.ts::invalidateBank` 的既有取舍。
 *
 * 类型一律从生成的 `components["schemas"]` 取（frontend/CLAUDE.md 硬规则），不手抄。
 */
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetch, apiFetchJson } from "../http";
import { qk } from "./keys";

type Schemas = components["schemas"];

export type Mistake = Schemas["MistakeOut"];

export async function fetchMyMistakes(includeMastered = false): Promise<Mistake[]> {
  return apiFetchJson<Mistake[]>(`/student/mistakes?includeMastered=${includeMastered ? "true" : "false"}`);
}

export async function removeMyMistake(questionId: string): Promise<void> {
  await apiFetch(`/student/mistakes/${encodeURIComponent(questionId)}`, { method: "DELETE" });
}

export async function markMistakeMastered(questionId: string): Promise<Mistake> {
  return apiFetchJson<Mistake>(`/student/mistakes/${encodeURIComponent(questionId)}/mastered`, { method: "POST" });
}

export function useMyMistakes(includeMastered = false) {
  return useQuery({ queryKey: qk.myMistakes(includeMastered), queryFn: () => fetchMyMistakes(includeMastered) });
}

export function invalidateMistakes(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: ["student", "mistakes"] });
}

export function useRemoveMyMistake() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (questionId: string) => removeMyMistake(questionId),
    onSuccess: () => invalidateMistakes(queryClient),
  });
}

export function useMarkMistakeMastered() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (questionId: string) => markMistakeMastered(questionId),
    onSuccess: () => invalidateMistakes(queryClient),
  });
}
