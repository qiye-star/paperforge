import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "../errors";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import { getAccessToken, getActiveTenantId } from "../auth/session";
import { createFetchEventSource, type FetchEventSourceFetch } from "./fetchEventSource";
import { SseWithPollingFallback, type EventSourceLike } from "./sse";

const encoder = new TextEncoder();

/** 把若干文本块塞进一个会正常结束的 `ReadableStream`（跨 chunk 边界用来验证缓冲）。 */
function streamOf(chunks: readonly string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

function responseOf(chunks: readonly string[], status = 200): Response {
  return new Response(streamOf(chunks), {
    status,
    headers: { "content-type": "text/event-stream" },
  });
}

interface Received {
  name: string;
  data: string | undefined;
}

function listen(source: EventSourceLike, names: readonly string[]): Received[] {
  const received: Received[] = [];
  for (const name of names) {
    source.addEventListener(name, (event) => received.push({ name, data: event.data }));
  }
  return received;
}

describe("createFetchEventSource 的请求（经 apiFetch）", () => {
  beforeEach(() => {
    vi.mocked(getAccessToken).mockReturnValue(null);
    vi.mocked(getActiveTenantId).mockReturnValue(null);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("带 Bearer/租户头与 Accept: text/event-stream，URL 由 apiFetch 加 /api 前缀", async () => {
    vi.mocked(getAccessToken).mockReturnValue("token-123");
    vi.mocked(getActiveTenantId).mockReturnValue("tenant-abc");
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const source = createFetchEventSource("/documents/doc-1/events");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/documents/doc-1/events");
    const headers = new Headers(init.headers);
    expect(headers.get("Authorization")).toBe("Bearer token-123");
    expect(headers.get("X-Tenant-Id")).toBe("tenant-abc");
    expect(headers.get("Accept")).toBe("text/event-stream");
    source.close();
  });

  it("apiFetch 抛出的鉴权错误（401 且静默刷新失败）算一次失败，派发 error", async () => {
    const { silentRefresh } = await import("../auth/session");
    vi.mocked(silentRefresh).mockResolvedValue(false);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ code: "unauthenticated" }), { status: 401 })),
    );

    const source = createFetchEventSource("/documents/doc-1/events");
    const errors: number[] = [];
    source.addEventListener("error", () => errors.push(1));

    // apiFetch 抛 ApiError → pump 的 catch 把它算作一次失败。
    await vi.waitFor(() => expect(errors.length).toBe(1));
    source.close();
  });
});

describe("createFetchEventSource 的 SSE 解帧", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("忽略 ping 注释、拼接多行 data、按 event 名派发，跨 chunk 也能解出完整帧", async () => {
    const ping = ": ping - 2026-09-25T00:00:00+00:00\r\n\r\n";
    const question = 'id: 5\r\nevent: question\r\ndata: {"number":"1"}\r\ndata: {"total":3}\r\n\r\n';
    const done = 'id: 6\r\nevent: done\r\ndata: {"ok":true}\r\n\r\n';
    const plain = "data: hello\r\n\r\n"; // 无 event: 行 → 派发给 message
    const fetchImpl: FetchEventSourceFetch = async () =>
      // 第二帧从中间切开：证明解析器对"一帧跨多个 chunk"是有缓冲的。
      responseOf([ping + question.slice(0, 12), question.slice(12) + done + plain]);

    const source = createFetchEventSource("/queue/events", { fetchImpl });
    const received = listen(source, ["message", "snapshot", "question", "done"]);

    await vi.waitFor(() => expect(received.length).toBe(3));
    await new Promise((resolve) => setTimeout(resolve, 10));

    // 只有三帧——ping 注释不产生任何事件。
    expect(received).toHaveLength(3);
    expect(received[0]).toEqual({ name: "question", data: '{"number":"1"}\n{"total":3}' });
    expect(received[1]).toEqual({ name: "done", data: '{"ok":true}' });
    expect(received[2]).toEqual({ name: "message", data: "hello" });
    source.close();
  });

  it("只有 LF（无 CR）的帧也能解析——不写死 CRLF", async () => {
    const fetchImpl: FetchEventSourceFetch = async () =>
      responseOf(["event: job\ndata: one\n\n"]);

    const source = createFetchEventSource("/queue/events", { fetchImpl });
    const received = listen(source, ["job"]);

    await vi.waitFor(() => expect(received.length).toBe(1));
    expect(received[0]).toEqual({ name: "job", data: "one" });
    source.close();
  });

  it("CRLF 横跨 chunk 边界（chunk 停在 \\r）时不会把一帧劈成两帧", async () => {
    // 第一块正好停在 `data: a` 之后的 `\r` 上，它的 `\n` 在下一块。
    // 若把孤立的 `\r` 当成行尾消费掉，下一块开头那个 `\n` 就成了"空行"，
    // 会提前 flush ——一帧被拆成两个事件。
    const fetchImpl: FetchEventSourceFetch = async () =>
      responseOf(["event: q\r\ndata: a\r", "\ndata: b\r\n\r\n"]);

    const source = createFetchEventSource("/queue/events", { fetchImpl });
    const received = listen(source, ["q"]);

    await vi.waitFor(() => expect(received.length).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({ name: "q", data: "a\nb" });
    source.close();
  });

  it("close() 中止在途读取、停止派发", async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    let capturedInit: RequestInit | undefined;
    const fetchImpl: FetchEventSourceFetch = async (_path, init) => {
      capturedInit = init;
      return new Response(stream, { status: 200 });
    };

    const source = createFetchEventSource("/queue/events", { fetchImpl });
    const received = listen(source, ["job"]);

    controller.enqueue(encoder.encode("event: job\r\ndata: first\r\n\r\n"));
    await vi.waitFor(() => expect(received.length).toBe(1));

    source.close();
    expect(capturedInit?.signal?.aborted).toBe(true);

    controller.enqueue(encoder.encode("event: job\r\ndata: second\r\n\r\n"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(received).toHaveLength(1);
  });
});

describe("createFetchEventSource 的失败上报", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("响应非 2xx 时派发 error（不能静默失败，否则降级永不触发）", async () => {
    const fetchImpl: FetchEventSourceFetch = async () => new Response("nope", { status: 500 });
    const source = createFetchEventSource("/queue/events", { fetchImpl });
    const errors: number[] = [];
    source.addEventListener("error", () => errors.push(1));

    await vi.waitFor(() => expect(errors.length).toBe(1));
    source.close();
  });

  it("流在未 close() 的情况下结束（连接被掐断）时派发 error", async () => {
    const fetchImpl: FetchEventSourceFetch = async () =>
      responseOf(["event: job\r\ndata: x\r\n\r\n"]);
    const source = createFetchEventSource("/queue/events", { fetchImpl });
    const errors: number[] = [];
    source.addEventListener("error", () => errors.push(1));

    await vi.waitFor(() => expect(errors.length).toBe(1));
    source.close();
  });

  it("读取抛异常时派发 error", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("connection reset"));
      },
    });
    const fetchImpl: FetchEventSourceFetch = async () => new Response(stream, { status: 200 });
    const source = createFetchEventSource("/queue/events", { fetchImpl });
    const errors: number[] = [];
    source.addEventListener("error", () => errors.push(1));

    await vi.waitFor(() => expect(errors.length).toBe(1));
    source.close();
  });

  it("ApiError 也是失败的一种（注入的 fetchImpl 直接抛）", async () => {
    const fetchImpl: FetchEventSourceFetch = async () => {
      throw new ApiError("service_unavailable", 503, "服务不可用", {});
    };
    const source = createFetchEventSource("/queue/events", { fetchImpl });
    const errors: number[] = [];
    source.addEventListener("error", () => errors.push(1));

    await vi.waitFor(() => expect(errors.length).toBe(1));
    source.close();
  });
});

describe("SseWithPollingFallback × createFetchEventSource（组合：流反复失败 → 降级轮询）", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("用真实的 fetch 版传输层驱动：连续失败达到阈值后进入 polling，轮询函数真的被调用", async () => {
    // 每次连接都返回一个"立刻正常结束"的空流——等价于连接被对端掐断，每次都算一次失败。
    // 修复前 createFetchEventSource 只派发一次 error 就永久停摆，失败计数停在 1，永远到不了阈值。
    let attempts = 0;
    const fetchImpl: FetchEventSourceFetch = async () => {
      attempts += 1;
      return responseOf([]);
    };
    const pollFn = vi.fn();

    const controller = new SseWithPollingFallback({
      url: "/documents/doc-1/events",
      eventNames: ["snapshot", "done"],
      onEvent: vi.fn(),
      pollFn,
      pollIntervalMs: 10,
      maxFailuresBeforeFallback: 3,
      // 默认退避是秒级，会把测试拖慢；注入 `[0]` 让重连立刻发生。
      createEventSource: (url) =>
        createFetchEventSource(url, { fetchImpl, reconnectDelaysMs: [0] }),
    });

    controller.start();
    // 传输层必须每次都重新尝试连接（而不是派发一次 error 就停）。
    await vi.waitFor(() => expect(controller.getMode()).toBe("polling"));
    expect(attempts).toBeGreaterThanOrEqual(3);

    // 降级之后的实际轮询调用（"stream drops → fall back to polling" 的验收行为）。
    await vi.waitFor(() => expect(pollFn).toHaveBeenCalled());
    controller.stop();
  });
});
