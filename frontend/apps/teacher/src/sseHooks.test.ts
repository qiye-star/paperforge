// @vitest-environment happy-dom
/**
 * `useSseWithPollingFallback` / `useDocumentEvents` 的 React 层回归（R24 修复轮）。
 *
 * 这两条行为只有"真的渲染 + 重渲染"才能观察到：一是换内联回调后事件仍交给最新闭包，
 * 二是 SSE 模式下 `snapshot` 也落进 `qk.documentProgress`。因此本文件是仓库里唯一需要
 * DOM 环境的测试——`@vitest-environment happy-dom` 只作用于本文件，别的测试继续跑纯 Node。
 * 连接本身用假的 `EventSourceLike` 注入，不发任何网络请求，也不需要 mock 鉴权。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import {
  qk,
  useDocumentEvents,
  useSseWithPollingFallback,
  type DocumentProgress,
  type EventSourceLike,
} from "@jianti/api-client";

class FakeEventSource implements EventSourceLike {
  listeners = new Map<string, Set<(event: MessageEvent) => void>>();
  closed = false;

  addEventListener(type: string, listener: (event: MessageEvent) => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }

  removeEventListener(type: string, listener: (event: MessageEvent) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  close(): void {
    this.closed = true;
  }

  emit(type: string, data?: string): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener({ data } as MessageEvent);
    }
  }
}

const PROGRESS: DocumentProgress = {
  attempt: 1,
  completedCount: 1,
  completedQuestionNumbers: [{ "1": "q-1" }],
  documentId: "doc-1",
  documentStatus: "extracting",
  failureStreak: 0,
  jobStatus: "running",
  lastError: null,
  leaseExpiresAt: null,
  maxAttempts: 3,
  message: null,
  nextAttemptAt: null,
  pauseReason: null,
  paused: false,
  percent: 33.3,
  phase: "extracting",
  questionTotal: 3,
  seq: 7,
  updatedAt: "2026-09-25T00:00:00+00:00",
  workerAlive: true,
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.clearAllMocks();
});

describe("useSseWithPollingFallback 的回调身份（修复 4）", () => {
  it("重渲染换新的内联 onEvent 后，事件交给最新闭包，且不重开连接", async () => {
    const fakeSource = new FakeEventSource();
    const createEventSource = vi.fn(() => fakeSource);
    const seen: string[] = [];
    let bump: () => void = () => {};

    function Harness() {
      const [version, setVersion] = useState(1);
      bump = () => setVersion((v) => v + 1);
      useSseWithPollingFallback({
        url: "/documents/doc-1/events",
        eventNames: ["snapshot"],
        // 内联箭头：每次渲染都是新闭包，带着当次的 version。修复前它会被第一次 start()
        // 捕获，之后一直停在 v1。
        onEvent: (_eventName, data) => seen.push(`v${version}:${data}`),
        pollFn: () => {},
        createEventSource,
      });
      return null;
    }

    await act(async () => {
      root.render(createElement(Harness));
    });
    expect(createEventSource).toHaveBeenCalledTimes(1);

    await act(async () => {
      bump();
    });
    // 同一个 URL：连接没有被重开——这正是"必须在 ref 里 latch 最新回调"的前提。
    expect(createEventSource).toHaveBeenCalledTimes(1);

    await act(async () => {
      fakeSource.emit("snapshot", '{"seq":1}');
    });

    expect(seen).toEqual(['v2:{"seq":1}']);
  });
});

describe("useDocumentEvents 的 snapshot 落缓存（修复 3）", () => {
  it("SSE 模式下 snapshot 写进 qk.documentProgress，与轮询兜底路径一致", async () => {
    const fakeSource = new FakeEventSource();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    function Harness() {
      useDocumentEvents("doc-1", { createEventSource: () => fakeSource });
      return null;
    }

    await act(async () => {
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(Harness)),
      );
    });

    await act(async () => {
      fakeSource.emit("snapshot", JSON.stringify(PROGRESS));
    });

    expect(queryClient.getQueryData(qk.documentProgress("doc-1"))).toEqual(PROGRESS);
  });
});
