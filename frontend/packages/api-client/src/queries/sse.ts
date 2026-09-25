/**
 * 通用的"SSE + 失败降级轮询"基础设施（docs/rebuild/09 第四节）。
 *
 * 08 阶段（识题管道）的 SSE 端点（`/api/documents/{id}/events` 等）还没合并进任何可用分支
 * （只在独立 worktree 里），所以这里**只写通用原语**，不写 `useDocumentEvents` 这类绑定具体
 * 资源的封装——那个端点存在之后，10 阶段照这里的模式接一个薄封装即可，本阶段无法端到端验证。
 *
 * 纯类、零 React、传输层可通过 `createEventSource` 注入——`frontend/` 没有 jsdom，
 * 纯 Node vitest 环境里没有全局 `EventSource`，靠依赖注入让 `sse.test.ts` 不需要新增测试
 * 基础设施就能跑。
 *
 * ## 默认传输层是 fetch 版，不是原生 `EventSource`（R24）
 *
 * 后端只认 `Authorization: Bearer` 请求头，而原生 `EventSource` 不能自定义请求头——用它
 * 这条流永远 401。默认走 `createFetchEventSource`（见该文件顶部），经 `apiFetch` 带上
 * Bearer/租户头。**不要**把它"简化"回 `new EventSource(url)`。
 */

import { createFetchEventSource } from "./fetchEventSource";

export interface EventSourceLike {
  addEventListener(type: string, listener: (event: MessageEvent) => void): void;
  removeEventListener(type: string, listener: (event: MessageEvent) => void): void;
  close(): void;
}

export type EventSourceFactory = (url: string) => EventSourceLike;

export interface SseWithPollingFallbackOptions {
  url: string;
  /** 要监听的具名 SSE 事件（如 `"question"`/`"done"`）；每个事件的 payload 是 `event.data` 原文。 */
  eventNames: readonly string[];
  onEvent: (eventName: string, data: string) => void;
  /** 降级轮询时调用；抛异常不会中断轮询循环，由调用方自己决定要不要在 `onEvent`/别处上报。 */
  pollFn: () => void | Promise<void>;
  pollIntervalMs?: number;
  /** 连续失败几次后降级为轮询，默认 3（docs/rebuild/09：「连续失败 3 次降级为 3 秒轮询」）。 */
  maxFailuresBeforeFallback?: number;
  createEventSource?: EventSourceFactory;
}

// R24：原生 EventSource 无法携带 Authorization 头，见文件顶部。
const defaultCreateEventSource: EventSourceFactory = (url) => createFetchEventSource(url);

type Mode = "sse" | "polling" | "stopped";

export class SseWithPollingFallback {
  private readonly url: string;
  private readonly eventNames: readonly string[];
  private readonly onEvent: (eventName: string, data: string) => void;
  private readonly pollFn: () => void | Promise<void>;
  private readonly pollIntervalMs: number;
  private readonly maxFailuresBeforeFallback: number;
  private readonly createEventSource: EventSourceFactory;

  private source: EventSourceLike | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private consecutiveFailures = 0;
  private mode: Mode = "stopped";
  private readonly boundHandlers = new Map<string, (event: MessageEvent) => void>();

  constructor(options: SseWithPollingFallbackOptions) {
    this.url = options.url;
    this.eventNames = options.eventNames;
    this.onEvent = options.onEvent;
    this.pollFn = options.pollFn;
    this.pollIntervalMs = options.pollIntervalMs ?? 3000;
    this.maxFailuresBeforeFallback = options.maxFailuresBeforeFallback ?? 3;
    this.createEventSource = options.createEventSource ?? defaultCreateEventSource;
  }

  getMode(): Mode {
    return this.mode;
  }

  start(): void {
    if (this.mode !== "stopped") return;
    this.openEventSource();
  }

  stop(): void {
    this.teardownEventSource();
    this.teardownPolling();
    this.mode = "stopped";
  }

  private openEventSource(): void {
    this.mode = "sse";
    const source = this.createEventSource(this.url);
    this.source = source;

    for (const eventName of this.eventNames) {
      const handler = (event: MessageEvent) => {
        this.consecutiveFailures = 0;
        this.onEvent(eventName, event.data as string);
      };
      this.boundHandlers.set(eventName, handler);
      source.addEventListener(eventName, handler);
    }

    const onError = () => {
      this.consecutiveFailures += 1;
      if (this.consecutiveFailures >= this.maxFailuresBeforeFallback) {
        this.teardownEventSource();
        this.startPolling();
      }
    };
    this.boundHandlers.set("error", onError);
    source.addEventListener("error", onError);
  }

  private teardownEventSource(): void {
    if (!this.source) return;
    for (const [eventName, handler] of this.boundHandlers) {
      this.source.removeEventListener(eventName, handler);
    }
    this.boundHandlers.clear();
    this.source.close();
    this.source = null;
  }

  private startPolling(): void {
    this.mode = "polling";
    this.pollTimer = setInterval(() => {
      void this.pollFn();
    }, this.pollIntervalMs);
  }

  private teardownPolling(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }
}
