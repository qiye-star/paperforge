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
  fetchMySubmission,
  invalidateMySubmission,
  removeAnswerImage,
  saveMyAnswers,
  startMySubmission,
  submitMySubmission,
  uploadAnswerImage,
  type AnswerResult,
  type MyAssignment,
  type MyResult,
  type MySubmission,
} from "./studentAssignments";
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
