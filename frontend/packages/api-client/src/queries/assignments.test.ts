/**
 * 作业读写查询层的请求形状 + 失效行为（docs/rebuild/13 Task 9）。只测纯异步函数 + 独立的
 * `invalidateAssignments`，不引入 React/DOM；`fetch` 用 stub，失效调用用真 `QueryClient` +
 * `vi.spyOn`（照 `papers.test.ts` 的约定）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import {
  adoptQuestionAiScores,
  closeAssignment,
  createAssignment,
  fetchAssignment,
  fetchAssignmentPreview,
  fetchAssignmentReport,
  fetchAssignmentRetries,
  fetchAssignmentRetryQuestions,
  fetchAssignmentStudentRetries,
  fetchAssignmentSubmissions,
  fetchAssignments,
  fetchQuestionAnswers,
  invalidateAssignments,
  publishAssignment,
  reopenAssignment,
  type AssignmentDetail,
  type AssignmentPage,
  type AssignmentPreview,
  type AssignmentReport,
  type AssignmentSummary,
  type QuestionAnswers,
  setAssignmentRetrySettings,
} from "./assignments";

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

const ASSIGNMENT_SUMMARY: AssignmentSummary = {
  id: "a-1",
  title: "第一次月考",
  code: "23456789",
  status: "active",
  answerMode: "both",
  dueAt: null,
  totalScore: 100,
  partialCreditMultiple: false,
  joinCodeEnabled: true,
  retryEnabled: true,
  retryReveal: "after_published",
  retryQuestionMode: "original",
  classes: [{ id: "c-1", name: "初三 1 班" }],
  counts: { assigned: 0, inProgress: 0, grading: 0, toReview: 0, reviewed: 0, published: 0 },
};

const ASSIGNMENT_PAGE: AssignmentPage = {
  items: [ASSIGNMENT_SUMMARY],
  pagination: { page: 1, pageSize: 30, total: 1, pageCount: 1 },
};

const ASSIGNMENT_DETAIL: AssignmentDetail = { ...ASSIGNMENT_SUMMARY, items: [] };

const ASSIGNMENT_PREVIEW: AssignmentPreview = {
  questionCount: 10,
  totalScore: 100,
  missingAnswerCount: 0,
  missingAnswerNumbers: [],
  subjectiveCount: 2,
};

const ASSIGNMENT_REPORT: AssignmentReport = {
  assignedCount: 30,
  gradedCount: 28,
  classAverageRate: 0.82,
  students: [],
  questions: [],
  tags: [],
  weakQuestionIds: [],
};

const QUESTION_ANSWERS: QuestionAnswers = {
  item: {
    questionId: "q-1",
    position: 1,
    maxScore: 5,
    snapshot: {
      number: "1",
      type: "single",
      stem: "1+1=？",
      options: [],
      answer: "B",
      analysis: null,
      answerStatus: "present",
      tags: [],
      sectionId: "sec-1",
      assets: [],
      material: null,
    },
  },
  answers: [],
};

describe("fetchAssignments", () => {
  it("GET /assignments，缺省不带查询参数", async () => {
    const calls = stubFetch(ASSIGNMENT_PAGE);
    await expect(fetchAssignments()).resolves.toEqual(ASSIGNMENT_PAGE);
    expect(calls[0]!.url).toBe("/api/assignments");
  });

  it("status/page 进查询串", async () => {
    const calls = stubFetch(ASSIGNMENT_PAGE);
    await fetchAssignments({ status: "active", page: 2 });
    const url = new URL(calls[0]!.url, "http://x");
    expect(url.pathname).toBe("/api/assignments");
    expect(url.searchParams.get("status")).toBe("active");
    expect(url.searchParams.get("page")).toBe("2");
  });
});

describe("createAssignment", () => {
  it("POST /assignments，body 原样", async () => {
    const calls = stubFetch(ASSIGNMENT_SUMMARY, 201);
    const body = {
      paperId: "p-1",
      title: "第一次月考",
      classIds: ["c-1"],
      answerMode: "both" as const,
      acknowledgeMissingAnswers: false,
      partialCreditMultiple: false,
      retryEnabled: true,
      retryReveal: "after_published" as const,
      retryQuestionMode: "original" as const,
    };
    const created = await createAssignment(body);
    expect(created).toEqual(ASSIGNMENT_SUMMARY);
    expect(calls[0]!.url).toBe("/api/assignments");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual(body);
  });
});

describe("fetchAssignmentPreview", () => {
  it("GET /assignments/preview?paperId=", async () => {
    const calls = stubFetch(ASSIGNMENT_PREVIEW);
    await expect(fetchAssignmentPreview("p-1")).resolves.toEqual(ASSIGNMENT_PREVIEW);
    expect(calls[0]!.url).toBe("/api/assignments/preview?paperId=p-1");
  });
});

describe("fetchAssignment", () => {
  it("GET /assignments/{id}", async () => {
    const calls = stubFetch(ASSIGNMENT_DETAIL);
    await expect(fetchAssignment("a-1")).resolves.toEqual(ASSIGNMENT_DETAIL);
    expect(calls[0]!.url).toBe("/api/assignments/a-1");
  });
});

describe("closeAssignment / reopenAssignment", () => {
  it("POST /assignments/{id}/close", async () => {
    const calls = stubFetch(ASSIGNMENT_SUMMARY);
    await closeAssignment("a-1");
    expect(calls[0]!.url).toBe("/api/assignments/a-1/close");
    expect(calls[0]!.init.method).toBe("POST");
  });

  it("POST /assignments/{id}/reopen", async () => {
    const calls = stubFetch(ASSIGNMENT_SUMMARY);
    await reopenAssignment("a-1");
    expect(calls[0]!.url).toBe("/api/assignments/a-1/reopen");
    expect(calls[0]!.init.method).toBe("POST");
  });
});

describe("fetchAssignmentReport", () => {
  it("GET /assignments/{id}/report，不带 classId 时查询串为空", async () => {
    const calls = stubFetch(ASSIGNMENT_REPORT);
    await fetchAssignmentReport("a-1");
    expect(calls[0]!.url).toBe("/api/assignments/a-1/report");
  });

  it("classId 进查询串", async () => {
    const calls = stubFetch(ASSIGNMENT_REPORT);
    await fetchAssignmentReport("a-1", "c-1");
    expect(calls[0]!.url).toBe("/api/assignments/a-1/report?classId=c-1");
  });
});

describe("fetchAssignmentSubmissions", () => {
  it("GET /assignments/{id}/submissions", async () => {
    const calls = stubFetch([]);
    await fetchAssignmentSubmissions("a-1", "c-1");
    expect(calls[0]!.url).toBe("/api/assignments/a-1/submissions?classId=c-1");
  });
});

describe("fetchQuestionAnswers", () => {
  it("GET /assignments/{id}/questions/{questionId}/answers", async () => {
    const calls = stubFetch(QUESTION_ANSWERS);
    await expect(fetchQuestionAnswers("a-1", "q-1")).resolves.toEqual(QUESTION_ANSWERS);
    expect(calls[0]!.url).toBe("/api/assignments/a-1/questions/q-1/answers");
  });
});

describe("adoptQuestionAiScores", () => {
  it("POST /assignments/{id}/questions/{questionId}/adopt，无 body", async () => {
    const calls = stubFetch({ adopted: 3 });
    const result = await adoptQuestionAiScores("a-1", "q-1");
    expect(result).toEqual({ adopted: 3 });
    expect(calls[0]!.url).toBe("/api/assignments/a-1/questions/q-1/adopt");
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.body).toBeUndefined();
  });
});

describe("publishAssignment", () => {
  it("POST /assignments/{id}/publish，缺省 body 为空对象", async () => {
    const calls = stubFetch({ published: 5, skipped: [] });
    await publishAssignment("a-1");
    expect(calls[0]!.url).toBe("/api/assignments/a-1/publish");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({});
  });

  it("submissionIds 原样进请求体", async () => {
    const calls = stubFetch({ published: 1, skipped: [] });
    await publishAssignment("a-1", { submissionIds: ["s-1"] });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ submissionIds: ["s-1"] });
  });
});

describe("invalidateAssignments", () => {
  it("失效字面量前缀 [\"assignments\"]（一次覆盖列表 + 该作业的详情/报表/提交列表/按题目视图）", () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    invalidateAssignments(client);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy).toHaveBeenNthCalledWith(1, { queryKey: ["assignments"] });
    // M1：整题采纳 / 发布连带批改台单份提交视图。
    expect(spy).toHaveBeenNthCalledWith(2, { queryKey: ["submissions"] });
  });
});

describe("交后重练（13c，教师端）", () => {
  it("setAssignmentRetrySettings：PUT /assignments/{id}/retry-settings，body 原样", async () => {
    const calls = stubFetch(ASSIGNMENT_SUMMARY);
    const body = { enabled: true, reveal: "after_due" as const, questionMode: "swap" as const };
    await setAssignmentRetrySettings("a-1", body);
    expect(calls[0]!.url).toBe("/api/assignments/a-1/retry-settings");
    expect(calls[0]!.init.method).toBe("PUT");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual(body);
  });

  it("汇总 / 每题 / 单个学生：路径与 classId 查询串", async () => {
    let calls = stubFetch([]);
    await fetchAssignmentRetries("a-1");
    await fetchAssignmentRetries("a-1", "c-1");
    expect(calls.map((c) => c.url)).toEqual(["/api/assignments/a-1/retries", "/api/assignments/a-1/retries?classId=c-1"]);

    calls = stubFetch([]);
    await fetchAssignmentRetryQuestions("a-1", "c-1");
    expect(calls[0]!.url).toBe("/api/assignments/a-1/retries/questions?classId=c-1");

    calls = stubFetch({ studentId: "st-1", name: "甲", attempts: [] });
    await fetchAssignmentStudentRetries("a-1", "st 1");
    expect(calls[0]!.url).toBe("/api/assignments/a-1/retries/students/st%201");
  });
});
