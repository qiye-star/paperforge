/**
 * 自主练习查询层（docs/rebuild/13 Task 9，契约 §4.1，`/student/practice`）：
 *
 *   `fetchPracticeOptions()`/`usePracticeOptions()`     → GET  /student/practice/options       可选知识点/学科/学段 + 错题数
 *   `fetchMyPractice()`/`useMyPractice()`               → GET  /student/practice               练习历史
 *   `createPracticeSession(body)`                        → POST /student/practice               新建一组练习；没题 422 `practice_no_questions`
 *   `fetchPracticeSession(id)`/`usePracticeSession(id)` → GET  /student/practice/{id}          已交的带 `results`
 *   `submitPractice(id, body)`                            → POST /student/practice/{id}/submit   交卷（填空不匹配时可能要交两轮，见下）
 *
 * `submitPractice` 按实际契约可能要交两轮：填空题归一化不匹配、且这轮没有一起带
 * `selfJudgedCorrect` 时，那道题判 `needsSelfJudge = true`、整个 session 仍未结束（`finishedAt`
 * 还是 `null`）；调用方（练习页）据此再交一次，这次每道 `needsSelfJudge` 的题带上学生自判的
 * `selfJudgedCorrect`。这一步与任务说明列出的 `task-9-brief.md` 描述一致（"已知出入"第二条），
 * 这里不做特殊分支——`submitPractice` 只是原样转发请求体，两轮与否由调用方决定。
 *
 * 失效规则：创建新练习改变练习历史列表 → 失效 `qk.myPractice()`；交卷改变这组练习的结果与历史
 * 摘要（`score`/`finishedAt`），并按 R15 影响错题本（练习提交也会让错题入本/移出）→ 失效
 * `qk.practiceSession(id)`、`qk.myPractice()`，外加复用 `mistakes.ts` 的 `invalidateMistakes`
 * （字面量前缀 `["student", "mistakes"]`，照 `papers.ts` 从 `bank.ts` 引入 `invalidateBank`
 * 的既有取舍）。
 *
 * 类型一律从生成的 `components["schemas"]` 取（frontend/CLAUDE.md 硬规则），不手抄。
 */
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetchJson, jsonRequest } from "../http";
import { qk } from "./keys";
import { invalidateMistakes } from "./mistakes";

type Schemas = components["schemas"];

export type PracticeOptions = Schemas["PracticeOptionsOut"];
export type PracticeSummary = Schemas["PracticeSummaryOut"];
export type PracticeCreateRequest = Schemas["PracticeCreateIn"];
export type PracticeSession = Schemas["PracticeSessionOut"];
export type PracticeSubmitRequest = Schemas["PracticeSubmitIn"];
export type PracticeResult = Schemas["PracticeResultOut"];

function practiceSessionPath(sessionId: string): string {
  return `/student/practice/${encodeURIComponent(sessionId)}`;
}

export async function fetchPracticeOptions(): Promise<PracticeOptions> {
  return apiFetchJson<PracticeOptions>("/student/practice/options");
}

export async function fetchMyPractice(): Promise<PracticeSummary[]> {
  return apiFetchJson<PracticeSummary[]>("/student/practice");
}

/** 带 `questionIds`（仅 `by_mistake`）时不看 `count`；没题 422 `practice_no_questions`。 */
export async function createPracticeSession(body: PracticeCreateRequest): Promise<PracticeSession> {
  return apiFetchJson<PracticeSession>("/student/practice", jsonRequest(body, "POST"));
}

export async function fetchPracticeSession(sessionId: string): Promise<PracticeSession> {
  return apiFetchJson<PracticeSession>(practiceSessionPath(sessionId));
}

/** 已交 409 `resource_not_writable`；填空不匹配未带自判时 session 可能仍未结束，见文件头说明。 */
export async function submitPractice(sessionId: string, body: PracticeSubmitRequest): Promise<PracticeResult> {
  return apiFetchJson<PracticeResult>(`${practiceSessionPath(sessionId)}/submit`, jsonRequest(body, "POST"));
}

export function usePracticeOptions() {
  return useQuery({ queryKey: qk.practiceOptions(), queryFn: fetchPracticeOptions });
}

export function useMyPractice() {
  return useQuery({ queryKey: qk.myPractice(), queryFn: fetchMyPractice });
}

export function usePracticeSession(sessionId: string | null) {
  return useQuery({
    queryKey: qk.practiceSession(sessionId ?? ""),
    queryFn: () => fetchPracticeSession(sessionId as string),
    enabled: Boolean(sessionId),
  });
}

export function useCreatePracticeSession() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: PracticeCreateRequest) => createPracticeSession(body),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: qk.myPractice() }),
  });
}

/** 失效这组练习本身 + 练习历史列表 + 错题本（R15：练习提交也会让错题入本/移出）。 */
export function invalidateAfterSubmitPractice(queryClient: QueryClient, sessionId: string): void {
  void queryClient.invalidateQueries({ queryKey: qk.practiceSession(sessionId) });
  void queryClient.invalidateQueries({ queryKey: qk.myPractice() });
  invalidateMistakes(queryClient);
}

export function useSubmitPractice() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { sessionId: string; body: PracticeSubmitRequest }) =>
      submitPractice(input.sessionId, input.body),
    onSuccess: (_result, variables) => invalidateAfterSubmitPractice(queryClient, variables.sessionId),
  });
}
