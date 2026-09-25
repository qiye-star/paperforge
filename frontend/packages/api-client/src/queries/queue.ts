/**
 * `/queue` 队列总览与控制（docs/plan/10 §2.2，上传工作台的 `ConcurrencyPanel` 用）。
 *
 * 操作名对应生成的 schema（openapi operationId）：
 *   `useQueueOverview`        → GET  /queue             （getExtractionQueue）
 *   `useSetQueueConcurrency`  → PUT  /queue/concurrency （setExtractionConcurrency）
 *   `usePauseQueue`           → POST /queue/pause       （pauseExtractionQueue）
 *   `useResumeQueue`          → POST /queue/resume      （resumeExtractionQueue）
 *   `useQueueEvents`          → GET  /queue/events       （streamQueueEvents，SSE）
 *
 * 四个变更都直接 `setQueryData(qk.queue(), ...)`：三个响应体里要么是 `QueueOverview`，
 * 要么是带 `overview` 的 `QueueActionResult`（见生成的 schema），因此不需要额外往返。
 */
import { useCallback, useMemo } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetchJson, jsonRequest } from "../http";
import { qk } from "./keys";
import type { EventSourceFactory, SseWithPollingFallbackOptions } from "./sse";
import { useSseWithPollingFallback } from "./useSseWithPollingFallback";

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

// ---------------------------------------------------------------------------
// 队列级 SSE（`streamQueueEvents`，docs/plan/10 §2.3）
// ---------------------------------------------------------------------------

/**
 * `streamQueueEvents` 实际会推的具名事件。
 *
 * 队列频道（`jianti:progress:queue:{tenant_id}`）只收 `job`/`done` 两类增量
 * （`ProgressBus.publish` 里 `if kind in ("job", "done")` 的过滤，见
 * `jianti_adapters/queue/events.py`），`snapshot` 则是 `iter_progress_events` 订阅建立后
 * 自己读一次队列总览发出的权威首帧。逐题事件（`phase`/`question`）**不会**出现在这条流上，
 * 所以不注册它们的监听器。
 */
export const QUEUE_EVENT_NAMES = ["snapshot", "job", "done"] as const;
export type QueueEventName = (typeof QUEUE_EVENT_NAMES)[number];

/** 队列 SSE 路径（相对约定，**不带** `/api` 前缀——由 `apiFetch` 补，同 R24）。 */
export function queueEventsUrl(): string {
  return "/queue/events";
}

export interface QueueEventsBindingInput {
  onEvent: (eventName: QueueEventName, data: string) => void;
  /** 降级轮询时调用（重取 `/queue` 总览）。 */
  poll: () => void | Promise<void>;
  createEventSource?: EventSourceFactory;
  pollIntervalMs?: number;
  maxFailuresBeforeFallback?: number;
}

/** 纯组装：不碰 React、不取数，测试可对着假的 `EventSourceLike` 断言绑定（照 documentEvents）。 */
export function buildQueueEventsOptions(
  input: QueueEventsBindingInput,
): SseWithPollingFallbackOptions {
  return {
    url: queueEventsUrl(),
    eventNames: QUEUE_EVENT_NAMES,
    onEvent: (eventName, data) => input.onEvent(eventName as QueueEventName, data),
    pollFn: input.poll,
    pollIntervalMs: input.pollIntervalMs,
    maxFailuresBeforeFallback: input.maxFailuresBeforeFallback,
    createEventSource: input.createEventSource,
  };
}

export interface UseQueueEventsOptions {
  /**
   * 每个事件的额外回调——要拿 `snapshot` 里的 `concurrency` 驱动并发控制器就在这里接。
   *
   * ⚠️ 与 `useDocumentEvents.onEvent` 同一个身份陷阱：底层 effect 只以
   * `url`/`pollIntervalMs`/`maxFailuresBeforeFallback` 为依赖，请传稳定引用
   * （`useCallback`）或只依赖 ref。
   */
  onEvent?: (eventName: QueueEventName, data: string) => void;
  createEventSource?: EventSourceFactory;
  pollIntervalMs?: number;
  enabled?: boolean;
}

/**
 * 绑定租户队列总览流，让"别的标签页改了并发/暂停了队列"能反映到本页。
 *
 * `snapshot` 事件与 `GET /queue` 是**同一形状**（`QueueOverview`，后端
 * `routers/queue.py::_fetch_snapshot` 的 docstring 明确"前端可无缝切换"），因此默认写回
 * `qk.queue()`，`useQueueOverview()` 的消费者自动拿到新值——不需要额外往返。降级轮询同理，
 * 重取 `/queue` 后写回同一个 key。回调 `onEvent` 留给调用方（比如并发面板）自己决定额外的
 * 接线，这个 hook 不替它做。
 */
export function useQueueEvents(options: UseQueueEventsOptions = {}): void {
  const queryClient = useQueryClient();
  const { onEvent, createEventSource, pollIntervalMs, enabled = true } = options;

  const handleEvent = useCallback(
    (eventName: QueueEventName, data: string) => {
      onEvent?.(eventName, data);
      if (eventName === "snapshot") {
        try {
          const overview = JSON.parse(data) as QueueOverview;
          if (overview && typeof overview === "object") {
            queryClient.setQueryData(qk.queue(), overview);
          }
        } catch {
          // 畸形快照忽略即可——下一次快照/轮询会覆盖，不该让整条实时流因此中断。
        }
      }
    },
    [onEvent, queryClient],
  );

  const poll = useCallback(async () => {
    queryClient.setQueryData(qk.queue(), await fetchQueueOverview());
  }, [queryClient]);

  const config = useMemo(() => {
    if (!enabled) return null;
    return buildQueueEventsOptions({ onEvent: handleEvent, poll, createEventSource, pollIntervalMs });
  }, [enabled, handleEvent, poll, createEventSource, pollIntervalMs]);

  useSseWithPollingFallback(config);
}
