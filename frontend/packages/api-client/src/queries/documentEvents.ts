/**
 * `GET /documents/{id}/events` 的 SSE 绑定（docs/plan/10 §2.5、docs/rebuild/10 §1.4）。
 *
 * 这是 `useSseWithPollingFallback`（09 阶段写好、单测齐全，但此前从没有真实调用点）的第一个
 * 生产调用点：把文档级识题进度流接上，事件名 `snapshot|phase|question|job|done`；连接连续
 * 失败降级后，轮询兜底打 `/documents/{id}/progress`（与 `snapshot` 事件同形状，
 * `DocumentProgress`，所以前端可以无缝切换）。
 *
 * `done` 触发 `qk.documents()` 失效——识题完成后列表/进度自动刷新，取代旧系统的
 * `window.location.reload()`（见 `MIGRATION_CHECKLIST.md`）。
 *
 * 传输层默认是 fetch 版 `createFetchEventSource`（经 `apiFetch` 带 Bearer 头），**不是**
 * 原生 `EventSource`——后者不能自定义请求头、在后端只认 Bearer 的鉴权下永远 401（R24，
 * 见 `sse.ts`/`fetchEventSource.ts` 顶部）。URL 因此是不带 `/api` 前缀的相对路径，
 * `/api` 由 `apiFetch` 补。要"简化"回去之前先读 R24。
 *
 * 纯函数 `buildDocumentEventsOptions` 与 `documentEventsUrl` 单独导出，让测试可以注入假的
 * `EventSourceLike` 直接断言 URL、注册的事件名与 `done` 回调，不需要 React 渲染环境
 * （照 `sse.test.ts` 的写法）。
 */
import { useCallback, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetchJson } from "../http";
import { qk } from "./keys";
import type { EventSourceFactory, SseWithPollingFallbackOptions } from "./sse";
import { useSseWithPollingFallback } from "./useSseWithPollingFallback";

export type DocumentProgress = components["schemas"]["DocumentProgress"];

/** 后端 `iter_progress_events` 推的五个具名事件（docs/rebuild/08 §2.2）。 */
export const DOCUMENT_EVENT_NAMES = ["snapshot", "phase", "question", "job", "done"] as const;
export type DocumentEventName = (typeof DOCUMENT_EVENT_NAMES)[number];

/**
 * SSE 流的路径（相对约定，**不带** `/api` 前缀——由 `apiFetch` 补，见文件顶部 R24 说明）。
 */
export function documentEventsUrl(documentId: string): string {
  return `/documents/${encodeURIComponent(documentId)}/events`;
}

/** SSE 降级后的轮询路径（相对 `apiFetchJson` 的约定，不带 `/api` 前缀——由 http.ts 补）。 */
export function documentProgressPath(documentId: string): string {
  return `/documents/${encodeURIComponent(documentId)}/progress`;
}

export interface DocumentEventsBindingInput {
  documentId: string;
  onEvent: (eventName: DocumentEventName, data: string) => void;
  /** 降级轮询时调用（打 `/documents/{id}/progress`）。 */
  poll: () => void | Promise<void>;
  createEventSource?: EventSourceFactory;
  pollIntervalMs?: number;
  maxFailuresBeforeFallback?: number;
}

/**
 * 纯组装：把文档 id + 回调拼成 `SseWithPollingFallbackOptions`。不碰 React、不取数，
 * 因此可以直接在 Node 里对着一份假的 `EventSourceLike` 验证绑定是否正确。
 */
export function buildDocumentEventsOptions(
  input: DocumentEventsBindingInput,
): SseWithPollingFallbackOptions {
  return {
    url: documentEventsUrl(input.documentId),
    eventNames: DOCUMENT_EVENT_NAMES,
    onEvent: (eventName, data) => input.onEvent(eventName as DocumentEventName, data),
    pollFn: input.poll,
    pollIntervalMs: input.pollIntervalMs,
    maxFailuresBeforeFallback: input.maxFailuresBeforeFallback,
    createEventSource: input.createEventSource,
  };
}

export interface UseDocumentEventsOptions {
  /**
   * 每个事件的额外回调；`done` 除了触发它，还会让 `qk.documents()` 失效（见上）。
   *
   * ⚠️ 请传入稳定的引用（`useCallback`）或只依赖 ref：底层 `useSseWithPollingFallback`
   * 的 effect 只以 `url`/`pollIntervalMs`/`maxFailuresBeforeFallback` 为依赖，同一份
   * `documentId` 下换掉 `onEvent` 不会重开连接——内联箭头函数会让处理器停留在旧闭包上。
   */
  onEvent?: (eventName: DocumentEventName, data: string) => void;
  createEventSource?: EventSourceFactory;
  pollIntervalMs?: number;
  enabled?: boolean;
}

/**
 * 绑定某个文档的识题进度流。`documentId` 为空或 `enabled === false` 时不打开连接
 * （`useSseWithPollingFallback(null)` 是 no-op）。
 */
export function useDocumentEvents(
  documentId: string | null | undefined,
  options: UseDocumentEventsOptions = {},
): void {
  const queryClient = useQueryClient();
  const { onEvent, createEventSource, pollIntervalMs, enabled = true } = options;

  const handleEvent = useCallback(
    (eventName: DocumentEventName, data: string) => {
      onEvent?.(eventName, data);
      if (eventName === "done" && documentId) {
        void queryClient.invalidateQueries({ queryKey: qk.documents() });
        void queryClient.invalidateQueries({ queryKey: qk.documentProgress(documentId) });
      }
    },
    [documentId, onEvent, queryClient],
  );

  const poll = useCallback(async () => {
    if (!documentId) return;
    const progress = await apiFetchJson<DocumentProgress>(documentProgressPath(documentId));
    queryClient.setQueryData(qk.documentProgress(documentId), progress);
  }, [documentId, queryClient]);

  const config = useMemo(() => {
    if (!documentId || !enabled) return null;
    return buildDocumentEventsOptions({
      documentId,
      onEvent: handleEvent,
      poll,
      createEventSource,
      pollIntervalMs,
    });
  }, [documentId, enabled, handleEvent, poll, createEventSource, pollIntervalMs]);

  useSseWithPollingFallback(config);
}
