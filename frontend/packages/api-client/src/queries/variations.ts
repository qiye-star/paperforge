/**
 * 变式生成查询层（docs/rebuild/11 §4.1/§4.2/§4.3，R1/R17/R20）：
 *
 *   `generateVariations()`          → POST /questions/{id}/variations           → { run, cached }
 *   `fetchVariationRun()`           → GET  /variation-runs/{runId}               → VariationRunOut
 *   `fetchVariationRunByKey()`      → GET  /variation-runs/by-key/{idempotencyKey} → VariationRunOut | null（404）
 *   `acceptVariationCandidates()`   → POST /variation-runs/{runId}/accept        → VariationAcceptOut
 *   `discardVariationRun()`         → POST /variation-runs/{runId}/discard       → VariationRunOut（已 cancelled 时幂等）
 *
 * **生成是同步请求**（R1）：nginx 已放开 `proxy_read_timeout 3600s`，后端在客户端断开时也不取消，
 * 断网后服务端照样跑完、同幂等键重放拿缓存（`cached: true`）。"状态订阅" = 调用方在 POST 期间
 * 按幂等键轮询 `GET /variation-runs/by-key/{key}`（Task 16 的 `useVariationRun`），不是这里的职责。
 *
 * `VariationRunOut` 本身就带 `cached` 字段（同一幂等键命中 `awaiting_teacher` 缓存时后端回
 * 200 而不是 201，字段照旧写在 body 里）——`generateVariations` 直接从响应体读 `cached`，
 * **不**区分 200/201：两种状态码都是"这次调用成功了"，调用方只需要看 `cached` 就知道是不是
 * 命中了之前那次的结果。
 *
 * **生成请求不设 `idempotent: true`**（`jsonRequest` 默认就不设，这里特意不传）——POST 默认不
 * 幂等，`http.ts` 因此不会自动重试；重放完全由幂等键（请求体里的 `idempotencyKey`）与调用方
 * 显式的状态机驱动（Task 16 `variationRunMachine.ts`），自动重试只会在运行还没建好时撞上
 * `idempotency_conflict`（409）。
 *
 * 类型一律从生成的 `components["schemas"]` 取（frontend/CLAUDE.md 硬规则），不手抄。
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { ApiError } from "../errors";
import { apiFetchJson, jsonRequest } from "../http";
import { invalidateBankAndQuestions } from "./questionBulk";

export type GenerateVariationsRequest = components["schemas"]["GenerateVariationsRequest"];
export type VariationRunOut = components["schemas"]["VariationRunOut"];
export type AcceptVariationCandidatesRequest = components["schemas"]["AcceptVariationCandidatesRequest"];
export type VariationAcceptOut = components["schemas"]["VariationAcceptOut"];

function variationRunPath(runId: string, action?: "accept" | "discard"): string {
  const base = `/variation-runs/${encodeURIComponent(runId)}`;
  return action ? `${base}/${action}` : base;
}

/**
 * `POST /questions/{id}/variations`——发起一次变式生成（同步）。同一幂等键命中 `awaiting_teacher`
 * 缓存时后端回 200，否则 201；两种都是成功，调用方按响应体里的 `cached` 分支即可。**不**传
 * `idempotent: true`，见文件头。
 */
export async function generateVariations(
  questionId: string,
  body: GenerateVariationsRequest,
): Promise<{ run: VariationRunOut; cached: boolean }> {
  const run = await apiFetchJson<VariationRunOut>(
    `/questions/${encodeURIComponent(questionId)}/variations`,
    jsonRequest(body, "POST"),
  );
  return { run, cached: run.cached };
}

/** `GET /variation-runs/{runId}`——按 id 直查一次运行（服务端顺带清一次僵尸判定，R17）。 */
export async function fetchVariationRun(runId: string): Promise<VariationRunOut> {
  return apiFetchJson<VariationRunOut>(variationRunPath(runId));
}

/**
 * `GET /variation-runs/by-key/{idempotencyKey}`——生成期间的轮询入口（Task 16）。404（这个键还
 * 没有对应的运行，或压根不存在）落回 `null`；其余错误照抛，调用方按 `.code` 分支。
 *
 * `options` 透传给 `apiFetchJson`（`signal`/`maxAttempts`，两者都是 `ApiFetchOptions` 已有的字段，
 * 这里只是把它们从调用方转发过去）——`useVariationRun.checkReplayBeforeClose`（final-review 残留轮
 * item 4）用它把关闭前的最后一次确认收紧成**一次尝试、约 5 s 超时**：轮询用的默认调用（不传
 * `options`）完全不受影响，还是走 `http.ts` 的默认重试。
 */
export async function fetchVariationRunByKey(
  idempotencyKey: string,
  options: { signal?: AbortSignal; maxAttempts?: number } = {},
): Promise<VariationRunOut | null> {
  try {
    return await apiFetchJson<VariationRunOut>(
      `/variation-runs/by-key/${encodeURIComponent(idempotencyKey)}`,
      options,
    );
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

/** `POST /variation-runs/{runId}/accept`——采用若干候选（1~3、不重复），落库并加入原题文件夹。 */
export async function acceptVariationCandidates(
  runId: string,
  candidateIds: readonly string[],
): Promise<VariationAcceptOut> {
  const body: AcceptVariationCandidatesRequest = { candidateIds: [...candidateIds] };
  return apiFetchJson<VariationAcceptOut>(variationRunPath(runId, "accept"), jsonRequest(body, "POST"));
}

/** `POST /variation-runs/{runId}/discard`——放弃本批；已经是 `cancelled` 时幂等返回 200。 */
export async function discardVariationRun(runId: string): Promise<VariationRunOut> {
  return apiFetchJson<VariationRunOut>(variationRunPath(runId, "discard"), { method: "POST" });
}

/**
 * `mutate({ runId, candidateIds })`——采用成功后题库多了新题，失效 `["bank"]` 与 `["questions"]`
 * （复用 `questionBulk.ts` 的 `invalidateBankAndQuestions`，同一口径，不再另起一份）。
 */
export function useAcceptVariationCandidates() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { runId: string; candidateIds: readonly string[] }) =>
      acceptVariationCandidates(input.runId, input.candidateIds),
    onSuccess: () => invalidateBankAndQuestions(queryClient),
  });
}

/**
 * `mutate(runId)`——放弃本批不产出任何题，题库/题目缓存不受影响，不失效任何 query key；
 * 运行状态本身由 Task 16 的 `variationRunMachine` 在本地维护，不经 TanStack Query 缓存。
 */
export function useDiscardVariationRun() {
  return useMutation({
    mutationFn: (runId: string) => discardVariationRun(runId),
  });
}
