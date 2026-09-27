/**
 * 教师端对 `@jianti/api-client` 查询层的消费契约（docs/plan/10 §2.7 列的四个可单测点）。
 *
 * 这些测试刻意放在 app 侧、通过包的公开入口 import——它们验证的是"上传/审核工作台拿到手上
 * 的这层 API 是否按约定请求"，与实现细节无关。没有 jsdom：只 mock 全局 `fetch`，SSE 用一份
 * 假的 `EventSourceLike`（写法照 `api-client/src/http.test.ts`、`sse.test.ts`）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buildDocumentEventsOptions,
  buildQueueEventsOptions,
  createDocument,
  DOCUMENT_EVENT_NAMES,
  documentEventsUrl,
  documentProgressPath,
  QUEUE_EVENT_NAMES,
  queueEventsUrl,
  requestUploadTicket,
  SseWithPollingFallback,
  submitToTicket,
  type EventSourceLike,
  type UploadTicket,
} from "@jianti/api-client";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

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

/** `fetchMock.mock.calls[0]` 的类型是 `[] | undefined`，断言成元组要先过 `unknown`（同 http.test.ts）。 */
function firstCall(fetchMock: ReturnType<typeof vi.fn>): [string, RequestInit] {
  return fetchMock.mock.calls[0] as unknown as [string, RequestInit];
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("documents.ts", () => {
  it("createDocument 把请求体原样 JSON 编码并 POST 到 /api/documents", async () => {
    const created = { documentId: "doc-1", dedup: false, status: "uploading" };
    const fetchMock = vi.fn(async () => jsonResponse(created));
    vi.stubGlobal("fetch", fetchMock);

    const body = {
      name: "2024 期末.pdf",
      pageCount: 12,
      checksum: "abc123",
      subject: "math",
      allowDuplicateName: false,
    };
    const result = await createDocument(body);

    const [url, init] = firstCall(fetchMock);
    expect(url).toBe("/api/documents");
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
    expect(JSON.parse(init.body as string)).toEqual(body);
    expect(result).toEqual(created);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("files.ts", () => {
  const ticket: UploadTicket = {
    url: "https://minio.test/jianti-originals",
    fields: { key: "doc/1.pdf", policy: "p", "x-amz-signature": "sig" },
    key: "doc/1.pdf",
    maxBytes: 1024,
    method: "POST",
  };

  it("requestUploadTicket 把用途/校验和/大小拼进 /api/files/upload-url 的 JSON 体", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(ticket));
    vi.stubGlobal("fetch", fetchMock);

    const request = {
      purpose: "original" as const,
      contentType: "application/pdf",
      size: 1234,
      sha256: "deadbeef",
    };
    const result = await requestUploadTicket(request);

    const [url, init] = firstCall(fetchMock);
    expect(url).toBe("/api/files/upload-url");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual(request);
    expect(result).toEqual(ticket);
  });

  it("submitToTicket 把票据 fields 与文件作为 multipart 直传到 ticket.url（不套 /api 前缀）", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    const file = new Blob(["%PDF-1.7"], { type: "application/pdf" });
    await submitToTicket(ticket, file, "考试.pdf");

    const [url, init] = firstCall(fetchMock);
    expect(url).toBe(ticket.url);
    expect(init.method).toBe("POST");
    const form = init.body;
    expect(form).toBeInstanceOf(FormData);
    const formData = form as FormData;
    expect(formData.get("key")).toBe("doc/1.pdf");
    expect(formData.get("policy")).toBe("p");
    expect(formData.get("x-amz-signature")).toBe("sig");
    const sentFile = formData.get("file") as File;
    expect(sentFile).toBeInstanceOf(Blob);
    expect(sentFile.name).toBe("考试.pdf");
  });

  it("submitToTicket 非 2xx 时抛 code=upload_failed 的 ApiError（MinIO 返回的是 S3 XML，不是 RFC7807）", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<Error/>", { status: 403 })));

    await expect(submitToTicket(ticket, new Blob(["x"]))).rejects.toMatchObject({
      code: "upload_failed",
      status: 403,
    });
  });
});

describe("documentEvents.ts", () => {
  it("绑定到 /documents/{id}/events（相对路径，/api 由 apiFetch 补），注册五个事件名", () => {
    const fakeSource = new FakeEventSource();
    const createEventSource = vi.fn(() => fakeSource);

    const options = buildDocumentEventsOptions({
      documentId: "doc-1",
      onEvent: vi.fn(),
      poll: vi.fn(),
      createEventSource,
    });
    const controller = new SseWithPollingFallback(options);
    controller.start();

    expect(createEventSource).toHaveBeenCalledWith("/documents/doc-1/events");
    for (const name of DOCUMENT_EVENT_NAMES) {
      expect(fakeSource.listeners.has(name)).toBe(true);
    }
    // `error` 是基础设施额外注册的，不在业务事件名清单里。
    expect(fakeSource.listeners.has("error")).toBe(true);
    expect(DOCUMENT_EVENT_NAMES).toEqual(["snapshot", "phase", "question", "job", "done"]);
  });

  it("done 事件触发传入的回调（其余事件原样透传）", () => {
    const fakeSource = new FakeEventSource();
    const onEvent = vi.fn();

    const options = buildDocumentEventsOptions({
      documentId: "doc-1",
      onEvent,
      poll: vi.fn(),
      createEventSource: () => fakeSource,
    });
    new SseWithPollingFallback(options).start();

    fakeSource.emit("phase", '{"phase":"extracting"}');
    fakeSource.emit("done", '{"documentId":"doc-1"}');

    expect(onEvent).toHaveBeenNthCalledWith(1, "phase", '{"phase":"extracting"}');
    expect(onEvent).toHaveBeenNthCalledWith(2, "done", '{"documentId":"doc-1"}');
  });

  it("URL 与轮询兜底路径（progress）按约定前缀拼装", () => {
    expect(documentEventsUrl("doc-1")).toBe("/documents/doc-1/events");
    expect(documentProgressPath("doc-1")).toBe("/documents/doc-1/progress");
  });
});

describe("queue.ts 的队列 SSE 绑定", () => {
  it("绑定到 /queue/events，注册 snapshot/job/done", () => {
    const fakeSource = new FakeEventSource();
    const createEventSource = vi.fn(() => fakeSource);

    const options = buildQueueEventsOptions({
      onEvent: vi.fn(),
      poll: vi.fn(),
      createEventSource,
    });
    new SseWithPollingFallback(options).start();

    expect(createEventSource).toHaveBeenCalledWith("/queue/events");
    for (const name of QUEUE_EVENT_NAMES) {
      expect(fakeSource.listeners.has(name)).toBe(true);
    }
    expect(fakeSource.listeners.has("error")).toBe(true);
    // 队列频道只转发 job/done（逐题的 phase/question 不会出现在这条流上）。
    expect(QUEUE_EVENT_NAMES).toEqual(["snapshot", "job", "done"]);
    expect(queueEventsUrl()).toBe("/queue/events");
  });

  it("snapshot 事件原样透传给 onEvent（回调交由调用方自己接线）", () => {
    const fakeSource = new FakeEventSource();
    const onEvent = vi.fn();
    const options = buildQueueEventsOptions({
      onEvent,
      poll: vi.fn(),
      createEventSource: () => fakeSource,
    });
    new SseWithPollingFallback(options).start();

    fakeSource.emit("snapshot", '{"concurrency":4,"paused":false,"total":0}');
    expect(onEvent).toHaveBeenCalledWith("snapshot", '{"concurrency":4,"paused":false,"total":0}');
  });
});
