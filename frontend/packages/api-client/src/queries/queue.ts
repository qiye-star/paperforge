/**
 * `/queue` 队列总览与控制（docs/plan/10 §2.2，上传工作台的 `ConcurrencyPanel` 用）。
 *
 * 操作名对应生成的 schema（openapi operationId）：
 *   `useQueueOverview`        → GET  /queue             （getExtractionQueue）
 *   `useSetQueueConcurrency`  → PUT  /queue/concurrency （setExtractionConcurrency）
 *   `usePauseQueue`           → POST /queue/pause       （pauseExtractionQueue）
 *   `useResumeQueue`          → POST /queue/resume      （resumeExtractionQueue）
 *
 * 四个变更都直接 `setQueryData(qk.queue(), ...)`：三个响应体里要么是 `QueueOverview`，
 * 要么是带 `overview` 的 `QueueActionResult`（见生成的 schema），因此不需要额外往返。
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetchJson, jsonRequest } from "../http";
import { qk } from "./keys";

export type QueueOverview = components["schemas"]["QueueOverview"];
export type QueueActionResult = components["schemas"]["QueueActionResult"];
export type SetConcurrencyRequest = components["schemas"]["SetConcurrencyRequest"];
export type PauseQueueRequest = components["schemas"]["PauseQueueRequest"];

export async function fetchQueueOverview(): Promise<QueueOverview> {
  return apiFetchJson<QueueOverview>("/queue");
}

export async function setQueueConcurrency(body: SetConcurrencyRequest): Promise<QueueOverview> {
  return apiFetchJson<QueueOverview>("/queue/concurrency", jsonRequest(body, "PUT"));
}

export async function pauseQueue(body: PauseQueueRequest = {}): Promise<QueueActionResult> {
  return apiFetchJson<QueueActionResult>("/queue/pause", jsonRequest(body));
}

export async function resumeQueue(): Promise<QueueActionResult> {
  return apiFetchJson<QueueActionResult>("/queue/resume", { method: "POST" });
}

export function useQueueOverview() {
  return useQuery({ queryKey: qk.queue(), queryFn: fetchQueueOverview });
}

export function useSetQueueConcurrency() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: setQueueConcurrency,
    // 服务端是权威现值（可能被别的标签页改过）——直接写回缓存，别自己拼。
    onSuccess: (overview) => {
      queryClient.setQueryData(qk.queue(), overview);
    },
  });
}

export function usePauseQueue() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: pauseQueue,
    onSuccess: (result) => {
      queryClient.setQueryData(qk.queue(), result.overview);
    },
  });
}

export function useResumeQueue() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: resumeQueue,
    onSuccess: (result) => {
      queryClient.setQueryData(qk.queue(), result.overview);
    },
  });
}
