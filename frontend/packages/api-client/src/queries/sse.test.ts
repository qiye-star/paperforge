import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SseWithPollingFallback, type EventSourceLike } from "./sse";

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
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ data } as MessageEvent);
    }
  }
}

describe("SseWithPollingFallback", () => {
  let fakeSource: FakeEventSource;
  let createEventSource: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    fakeSource = new FakeEventSource();
    createEventSource = vi.fn(() => fakeSource);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("正常事件按名字派发给 onEvent，不计入失败计数", () => {
    const onEvent = vi.fn();
    const controller = new SseWithPollingFallback({
      url: "/api/documents/1/events",
      eventNames: ["question", "done"],
      onEvent,
      pollFn: vi.fn(),
      createEventSource,
    });

    controller.start();
    fakeSource.emit("question", '{"index":1}');
    fakeSource.emit("done");

    expect(onEvent).toHaveBeenNthCalledWith(1, "question", '{"index":1}');
    expect(onEvent).toHaveBeenNthCalledWith(2, "done", undefined);
    expect(controller.getMode()).toBe("sse");
  });

  it("连续 3 次 error 后降级为轮询，并关闭 EventSource", () => {
    const pollFn = vi.fn();
    const controller = new SseWithPollingFallback({
      url: "/api/documents/1/events",
      eventNames: ["question"],
      onEvent: vi.fn(),
      pollFn,
      maxFailuresBeforeFallback: 3,
      pollIntervalMs: 3000,
      createEventSource,
    });

    controller.start();
    fakeSource.emit("error");
    fakeSource.emit("error");
    expect(controller.getMode()).toBe("sse");
    expect(fakeSource.closed).toBe(false);

    fakeSource.emit("error");
    expect(controller.getMode()).toBe("polling");
    expect(fakeSource.closed).toBe(true);

    expect(pollFn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(3000);
    expect(pollFn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(3000);
    expect(pollFn).toHaveBeenCalledTimes(2);
  });

  it("成功事件会重置失败计数——3 次里穿插一次成功不会触发降级", () => {
    const pollFn = vi.fn();
    const controller = new SseWithPollingFallback({
      url: "/api/documents/1/events",
      eventNames: ["question"],
      onEvent: vi.fn(),
      pollFn,
      maxFailuresBeforeFallback: 3,
      createEventSource,
    });

    controller.start();
    fakeSource.emit("error");
    fakeSource.emit("error");
    fakeSource.emit("question", "ok");
    fakeSource.emit("error");
    fakeSource.emit("error");

    expect(controller.getMode()).toBe("sse");
    vi.advanceTimersByTime(10_000);
    expect(pollFn).not.toHaveBeenCalled();
  });

  it("stop() 在 SSE 模式下关闭连接；在轮询模式下清掉定时器", () => {
    const pollFn = vi.fn();
    const controller = new SseWithPollingFallback({
      url: "/api/documents/1/events",
      eventNames: ["question"],
      onEvent: vi.fn(),
      pollFn,
      maxFailuresBeforeFallback: 1,
      pollIntervalMs: 3000,
      createEventSource,
    });

    controller.start();
    fakeSource.emit("error");
    expect(controller.getMode()).toBe("polling");

    controller.stop();
    expect(controller.getMode()).toBe("stopped");
    vi.advanceTimersByTime(10_000);
    expect(pollFn).not.toHaveBeenCalled();
  });

  it("start() 之后再调用一次是幂等的（不会重复创建连接）", () => {
    const controller = new SseWithPollingFallback({
      url: "/api/documents/1/events",
      eventNames: ["question"],
      onEvent: vi.fn(),
      pollFn: vi.fn(),
      createEventSource,
    });

    controller.start();
    controller.start();

    expect(createEventSource).toHaveBeenCalledTimes(1);
  });
});
