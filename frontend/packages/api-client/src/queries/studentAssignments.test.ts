/**
 * 学生作答查询层的请求形状 + `uploadAnswerImage` 组合流程 + 失效行为（docs/rebuild/13 Task 9）。
 * 只测纯异步函数，不引入 React/DOM；`fetch` 用 stub，失效调用用真 `QueryClient` + `vi.spyOn`
 * （照 `papers.test.ts` 的约定）。`uploadAnswerImage` 打三次请求：票据（`/api` 前缀）、直传
 * （票据里的绝对 URL，不带 `/api`）、确认（`/api` 前缀）——用 URL 前缀区分三次调用命中的是
 * 同一个全局 `fetch` mock 的第几次。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import {
  confirmAnswerImage,
  fetchMyAssignments,
  fetchMyResult,
  fetchMyRetries,
  fetchMySubmission,
  invalidateMySubmission,
  removeAnswerImage,
  saveMyAnswers,
  startMyRetry,
  startMySubmission,
  submitMySubmission,
  uploadAnswerImage,
  type AnswerResult,
  type MyAssignment,
  type MyResult,
  type MySubmission,
} from "./studentAssignments";
import { ApiError } from "../errors";
import { submitToTicket } from "./files";
import { qk } from "./keys";

interface FetchCall {
  url: string;
  init: RequestInit;
}

function stubFetch(responseBody: unknown, status = 200) {
  const calls: FetchCall[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(responseBody), {
        status,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const ANSWER: AnswerResult = { choiceKeys: null, text: null, images: [], answeredAt: null };

const MY_ASSIGNMENT: MyAssignment = {
  submissionId: "sub-1",
  assignmentId: "a-1",
  title: "第一次月考",
  dueAt: null,
  answerMode: "both",
  status: "assigned",
  totalScore: null,
  maxScore: 100,
  submittedAt: null,
  closed: false,
  pastDue: false,
  questionCount: 20,
  answeredCount: 0,
  retryEnabled: false,
};

const MY_SUBMISSION: MySubmission = {
  id: "sub-1",
  status: "in_progress",
  title: "第一次月考",
  answerMode: "both",
  dueAt: null,
  pastDue: false,
  closed: false,
  items: [],
};

const MY_RESULT: MyResult = {
  title: "第一次月考",
  totalScore: 88,
  maxScore: 100,
  teacherComment: "不错",
  items: [],
};

describe("fetchMyAssignments", () => {
  it("GET /student/assignments", async () => {
    const calls = stubFetch([MY_ASSIGNMENT]);
    await expect(fetchMyAssignments()).resolves.toEqual([MY_ASSIGNMENT]);
    expect(calls[0]!.url).toBe("/api/student/assignments");
  });
});

describe("startMySubmission", () => {
  it("POST /student/submissions/{id}/start，无 body", async () => {
    const calls = stubFetch(MY_SUBMISSION);
    await startMySubmission("sub-1");
    expect(calls[0]!.url).toBe("/api/student/submissions/sub-1/start");
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.body).toBeUndefined();
  });
});

describe("fetchMySubmission", () => {
  it("GET /student/submissions/{id}", async () => {
    const calls = stubFetch(MY_SUBMISSION);
    await expect(fetchMySubmission("sub-1")).resolves.toEqual(MY_SUBMISSION);
    expect(calls[0]!.url).toBe("/api/student/submissions/sub-1");
  });
});

describe("saveMyAnswers", () => {
  it("PUT /student/submissions/{id}/answers，body 原样", async () => {
    const calls = stubFetch({ savedAt: "2026-01-01T00:00:00Z" });
    const body = { answers: [{ questionId: "q-1", text: "42" }] };
    await saveMyAnswers("sub-1", body);
    expect(calls[0]!.url).toBe("/api/student/submissions/sub-1/answers");
    expect(calls[0]!.init.method).toBe("PUT");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual(body);
  });
});

describe("confirmAnswerImage / removeAnswerImage", () => {
  it("POST /student/submissions/{id}/answers/{questionId}/images，body 原样", async () => {
    const calls = stubFetch(ANSWER);
    await confirmAnswerImage("sub-1", "q-1", { key: "k-1", contentType: "image/jpeg", width: 800, height: 600 });
    expect(calls[0]!.url).toBe("/api/student/submissions/sub-1/answers/q-1/images");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      key: "k-1",
      contentType: "image/jpeg",
      width: 800,
      height: 600,
    });
  });

  it("DELETE .../images?key=，key 做 URL 编码", async () => {
    const calls = stubFetch(ANSWER);
    await removeAnswerImage("sub-1", "q-1", "submissions/sub-1/q-1/0.jpg");
    expect(calls[0]!.url).toBe(
      "/api/student/submissions/sub-1/answers/q-1/images?key=submissions%2Fsub-1%2Fq-1%2F0.jpg",
    );
    expect(calls[0]!.init.method).toBe("DELETE");
  });
});

describe("submitMySubmission", () => {
  it("POST /student/submissions/{id}/submit", async () => {
    const result = { status: "grading" as const, autoScoredCount: 3, pendingCount: 1 };
    const calls = stubFetch(result);
    await expect(submitMySubmission("sub-1")).resolves.toEqual(result);
    expect(calls[0]!.url).toBe("/api/student/submissions/sub-1/submit");
    expect(calls[0]!.init.method).toBe("POST");
  });
});

describe("fetchMyResult", () => {
  it("GET /student/submissions/{id}/result", async () => {
    const calls = stubFetch(MY_RESULT);
    await expect(fetchMyResult("sub-1")).resolves.toEqual(MY_RESULT);
    expect(calls[0]!.url).toBe("/api/student/submissions/sub-1/result");
  });
});

describe("uploadAnswerImage", () => {
  it("依次调用票据 → 直传（票据绝对 URL）→ 确认，三步共用同一个 key", async () => {
    const calls: FetchCall[] = [];
    const ticket = {
      key: "submissions/sub-1/q-1/0.jpg",
      method: "POST",
      url: "https://minio.example.test/jianti-bucket",
      fields: { policy: "p", "x-amz-signature": "sig" },
      maxBytes: 10 * 1024 * 1024,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit = {}) => {
        calls.push({ url, init });
        if (url === "/api/files/upload-url") {
          return new Response(JSON.stringify(ticket), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url === ticket.url) {
          return new Response(null, { status: 204 });
        }
        return new Response(JSON.stringify(ANSWER), { status: 200, headers: { "content-type": "application/json" } });
      }),
    );

    const blob = new Blob(["fake-image-bytes"], { type: "image/jpeg" });
    const result = await uploadAnswerImage({
      submissionId: "sub-1",
      questionId: "q-1",
      index: 0,
      blob,
      contentType: "image/jpeg",
      width: 800,
      height: 600,
    });

    expect(result).toEqual(ANSWER);
    expect(calls).toHaveLength(3);

    expect(calls[0]!.url).toBe("/api/files/upload-url");
    const ticketBody = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
    expect(ticketBody).toEqual({
      purpose: "submission",
      contentType: "image/jpeg",
      size: blob.size,
      submissionId: "sub-1",
      questionId: "q-1",
      index: 0,
    });

    expect(calls[1]!.url).toBe(ticket.url);
    expect(calls[1]!.init.method).toBe("POST");
    expect(calls[1]!.init.body).toBeInstanceOf(FormData);

    expect(calls[2]!.url).toBe("/api/student/submissions/sub-1/answers/q-1/images");
    expect(JSON.parse(String(calls[2]!.init.body))).toEqual({
      key: ticket.key,
      contentType: "image/jpeg",
      width: 800,
      height: 600,
    });
  });
});

describe("uploadAnswerImage 失败路径（终审 C-I2）：任何一步失败都是 ApiError，带出错的步骤", () => {
  const TICKET = {
    key: "submissions/sub-1/q-1/0.jpg",
    method: "POST",
    url: "https://minio.example.test/jianti-bucket",
    fields: { policy: "p", "x-amz-signature": "sig" },
    maxBytes: 10 * 1024 * 1024,
  };
  const INPUT = {
    submissionId: "sub-1",
    questionId: "q-1",
    index: 0,
    blob: new Blob(["fake-image-bytes"], { type: "image/jpeg" }),
    contentType: "image/jpeg",
    width: 800,
    height: 600,
  };
  type Step = "ticket" | "upload" | "confirm";

  /** 在 `failAt` 这一步让 `fetch` 本身 reject（断网：浏览器抛 `TypeError: Failed to fetch`）。 */
  function stubNetworkDropAt(failAt: Step) {
    const steps: Step[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const step: Step =
          url === "/api/files/upload-url" ? "ticket" : url === TICKET.url ? "upload" : "confirm";
        steps.push(step);
        if (step === failAt) throw new TypeError("Failed to fetch");
        if (step === "ticket") {
          return new Response(JSON.stringify(TICKET), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (step === "upload") return new Response(null, { status: 204 });
        return new Response(JSON.stringify(ANSWER), { status: 200, headers: { "content-type": "application/json" } });
      }),
    );
    return steps;
  }

  async function caught(promise: Promise<unknown>): Promise<ApiError> {
    const error = await promise.then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(ApiError);
    return error as ApiError;
  }

  it.each<[Step, Step[]]>([
    ["ticket", ["ticket"]],
    ["upload", ["ticket", "upload"]],
    ["confirm", ["ticket", "upload", "confirm"]],
  ])("%s 这一步断网 → ApiError(upload_failed)、可重试、extra.step 指明哪一步", async (failAt, reached) => {
    const steps = stubNetworkDropAt(failAt);
    const error = await caught(uploadAnswerImage(INPUT));
    expect(steps).toEqual(reached);
    expect(error.code).toBe("upload_failed");
    expect(error.status).toBe(0);
    expect(error.retryable).toBe(true);
    expect(error.extra.step).toBe(failAt);
    // 拿到票据之后的失败带出 key；直传已经成功（确认那一步才断）时 uploaded = true，调用方重试可以只重做确认。
    expect(error.extra.key).toBe(failAt === "ticket" ? undefined : TICKET.key);
    expect(error.extra.uploaded).toBe(failAt === "confirm");
  });

  it("后端返回的 ApiError（如票据 413 payload_too_large）code / status 原样保留，不被改写成 upload_failed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ code: "payload_too_large", detail: "图片超过 10MB", extra: {} }), {
          status: 413,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    const error = await caught(uploadAnswerImage(INPUT));
    expect(error.code).toBe("payload_too_large");
    expect(error.status).toBe(413);
    expect(error.extra.step).toBe("ticket");
    expect(error.extra.uploaded).toBe(false);
  });

  /** 票据、直传成功，确认那一步由 `confirm` 给响应。 */
  function stubConfirmResponse(confirm: () => Response) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/files/upload-url") {
          return new Response(JSON.stringify(TICKET), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url === TICKET.url) return new Response(null, { status: 204 });
        return confirm();
      }),
    );
  }

  it.each<[string, number, boolean]>([
    ["image_dimension_mismatch", 422, false],
    ["image_undecodable", 422, false],
    ["payload_too_large", 413, false],
    ["internal_error", 500, true],
  ])("确认步服务端返回 %s → code / status / retryable 保留，extra 带 step=confirm、key、uploaded=true", async (code, status, retryable) => {
    stubConfirmResponse(
      () =>
        new Response(JSON.stringify({ code, detail: "服务端文案", retryable, extra: { reason: "x" } }), {
          status,
          headers: { "content-type": "application/json" },
        }),
    );
    const error = await caught(uploadAnswerImage(INPUT));
    expect(error.code).toBe(code);
    expect(error.status).toBe(status);
    expect(error.retryable).toBe(retryable);
    expect(error.extra).toMatchObject({ step: "confirm", key: TICKET.key, uploaded: true, reason: "x" });
  });

  it("直传被 MinIO 拒（非 2xx、S3 XML 错误体）→ ApiError(upload_failed)，extra.step = upload", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/files/upload-url") {
          return new Response(JSON.stringify(TICKET), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
      }),
    );
    const error = await caught(uploadAnswerImage(INPUT));
    expect(error.code).toBe("upload_failed");
    expect(error.status).toBe(403);
    expect(error.extra.step).toBe("upload");
  });
});

describe("submitToTicket 断网（终审 C-I2）", () => {
  it("fetch reject → ApiError(upload_failed)，不是裸 TypeError", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );
    const ticket = {
      key: "submissions/sub-1/q-1/0.jpg",
      method: "POST",
      url: "https://minio.example.test/jianti-bucket",
      fields: {},
      maxBytes: 1024,
    };
    const error = await submitToTicket(ticket, new Blob(["x"])).then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe("upload_failed");
    expect((error as ApiError).retryable).toBe(true);
  });
});

describe("invalidateMySubmission", () => {
  it("失效 qk.myAssignments() + qk.mySubmission(id)", () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    invalidateMySubmission(client, "sub-1");
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy).toHaveBeenNthCalledWith(1, { queryKey: qk.myAssignments() });
    expect(spy).toHaveBeenNthCalledWith(2, { queryKey: qk.mySubmission("sub-1") });
  });
});

describe("交后重练（13c）", () => {
  it("fetchMyRetries：GET /student/assignments/{submissionId}/retries（挂在 assignments 下）", async () => {
    const calls = stubFetch({ settings: {}, unlocked: false, reason: "not_revealed", revealAt: null, attempts: [] });
    const overview = await fetchMyRetries("s 1");
    expect(overview.reason).toBe("not_revealed");
    expect(calls[0]!.url).toBe("/api/student/assignments/s%201/retries");
    expect(calls[0]!.init.method ?? "GET").toBe("GET");
  });

  it("startMyRetry：POST，未解锁 409 retry_unavailable 保留 extra.reason", async () => {
    const calls = stubFetch({ id: "ps-1", assignmentId: "a-1", mode: "assignment_retry" });
    expect((await startMyRetry("s-1")).mode).toBe("assignment_retry");
    expect(calls[0]!.url).toBe("/api/student/assignments/s-1/retries");
    expect(calls[0]!.init.method).toBe("POST");

    stubFetch(
      { type: "about:blank", title: "x", status: 409, code: "retry_unavailable", detail: "x", extra: { reason: "not_revealed" }, retryable: false },
      409,
    );
    await expect(startMyRetry("s-1")).rejects.toMatchObject({ code: "retry_unavailable", status: 409 });
  });
});
