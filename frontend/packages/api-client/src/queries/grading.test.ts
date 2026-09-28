/**
 * 批改台查询层的请求形状 + 失效行为（docs/rebuild/13 Task 9）。只测纯异步函数 + 独立的
 * `invalidateGradingAction`，不引入 React/DOM；`fetch` 用 stub，失效调用用真 `QueryClient` +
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
  adoptAiScore,
  adoptAllAiScores,
  fetchGradingQueue,
  fetchSubmissionForReview,
  invalidateGradingAction,
  invalidateGradingQueue,
  rejectAiScores,
  resumeGradingQueue,
  retrySubmissionGrading,
  setSubmissionScore,
  updateSubmissionComment,
  type GradingQueueStatus,
  type SubmissionReview,
} from "./grading";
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

const SUBMISSION_REVIEW: SubmissionReview = {
  id: "sub-1",
  status: "ai_graded",
  student: { id: "st-1", name: "演示学生", studentNo: "S0001" },
  className: "初三 1 班",
  teacherComment: "",
  totalScore: null,
  grading: null,
  items: [],
};

describe("fetchSubmissionForReview", () => {
  it("GET /submissions/{id}", async () => {
    const calls = stubFetch(SUBMISSION_REVIEW);
    await expect(fetchSubmissionForReview("sub-1")).resolves.toEqual(SUBMISSION_REVIEW);
    expect(calls[0]!.url).toBe("/api/submissions/sub-1");
  });
});

describe("setSubmissionScore", () => {
  it("PUT /submissions/{id}/scores/{questionId}，body 原样", async () => {
    const result = {
      score: 4.5,
      gradedBy: "teacher",
      confirmed: true,
      comment: null,
      aiScore: null,
      aiComment: null,
      aiKeyPoints: null,
      aiConfidence: null,
      lowConfidence: false,
      needsReview: false,
    };
    const calls = stubFetch(result);
    const saved = await setSubmissionScore("sub-1", "q-1", { score: 4.5 });
    expect(saved).toEqual(result);
    expect(calls[0]!.url).toBe("/api/submissions/sub-1/scores/q-1");
    expect(calls[0]!.init.method).toBe("PUT");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ score: 4.5 });
  });
});

describe("adoptAiScore", () => {
  it("POST /submissions/{id}/scores/{questionId}/adopt，无 body", async () => {
    const calls = stubFetch({ score: 5, gradedBy: "ai", confirmed: true, comment: null, aiScore: 5, aiComment: null, aiKeyPoints: null, aiConfidence: 0.9, lowConfidence: false, needsReview: false });
    await adoptAiScore("sub-1", "q-1");
    expect(calls[0]!.url).toBe("/api/submissions/sub-1/scores/q-1/adopt");
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.body).toBeUndefined();
  });
});

describe("adoptAllAiScores", () => {
  it("POST /submissions/{id}/adopt-all", async () => {
    const calls = stubFetch({ adopted: 4 });
    const result = await adoptAllAiScores("sub-1");
    expect(result).toEqual({ adopted: 4 });
    expect(calls[0]!.url).toBe("/api/submissions/sub-1/adopt-all");
    expect(calls[0]!.init.method).toBe("POST");
  });
});

describe("rejectAiScores", () => {
  it("POST /submissions/{id}/reject-ai", async () => {
    const calls = stubFetch({ rejected: 2 });
    const result = await rejectAiScores("sub-1");
    expect(result).toEqual({ rejected: 2 });
    expect(calls[0]!.url).toBe("/api/submissions/sub-1/reject-ai");
    expect(calls[0]!.init.method).toBe("POST");
  });
});

describe("updateSubmissionComment", () => {
  it("PATCH /submissions/{id}，body 原样", async () => {
    const calls = stubFetch(SUBMISSION_REVIEW);
    await updateSubmissionComment("sub-1", { teacherComment: "继续加油" });
    expect(calls[0]!.url).toBe("/api/submissions/sub-1");
    expect(calls[0]!.init.method).toBe("PATCH");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ teacherComment: "继续加油" });
  });
});

describe("retrySubmissionGrading", () => {
  it("POST /submissions/{id}/grading/retry", async () => {
    const calls = stubFetch({ queued: true });
    const result = await retrySubmissionGrading("sub-1");
    expect(result).toEqual({ queued: true });
    expect(calls[0]!.url).toBe("/api/submissions/sub-1/grading/retry");
    expect(calls[0]!.init.method).toBe("POST");
  });
});

const GRADING_QUEUE: GradingQueueStatus = { paused: false, pauseReason: null, queued: 0, running: 0, failed: 0 };

describe("fetchGradingQueue", () => {
  it("GET /queue/grading", async () => {
    const calls = stubFetch(GRADING_QUEUE);
    await expect(fetchGradingQueue()).resolves.toEqual(GRADING_QUEUE);
    expect(calls[0]!.url).toBe("/api/queue/grading");
    expect(calls[0]!.init.method ?? "GET").toBe("GET");
  });
});

describe("resumeGradingQueue", () => {
  it("POST /queue/grading/resume，无 body，回执是恢复后的队列状态", async () => {
    const resumed: GradingQueueStatus = { ...GRADING_QUEUE, paused: false };
    const calls = stubFetch(resumed);
    const result = await resumeGradingQueue();
    expect(result).toEqual(resumed);
    expect(calls[0]!.url).toBe("/api/queue/grading/resume");
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.body).toBeUndefined();
  });
});

describe("invalidateGradingQueue", () => {
  it("失效 qk.gradingQueue()", () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    invalidateGradingQueue(client);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenNthCalledWith(1, { queryKey: qk.gradingQueue() });
  });
});

describe("invalidateGradingAction", () => {
  it("带 questionId：失效 submissionReview(id) + assignmentSubmissions 前缀 + questionAnswers 前缀", () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    invalidateGradingAction(client, { assignmentId: "a-1", submissionId: "sub-1", questionId: "q-1" });
    expect(spy).toHaveBeenCalledTimes(5);
    expect(spy).toHaveBeenNthCalledWith(1, { queryKey: qk.submissionReview("sub-1") });
    expect(spy).toHaveBeenNthCalledWith(2, { queryKey: ["assignments", "a-1", "submissions"] });
    expect(spy).toHaveBeenNthCalledWith(3, { queryKey: ["assignments", "a-1", "questions", "q-1", "answers"] });
    // M2：动了分数 → 作业详情（exact）与报表（前缀）也失效。
    expect(spy).toHaveBeenNthCalledWith(4, { queryKey: qk.assignment("a-1"), exact: true });
    expect(spy).toHaveBeenNthCalledWith(5, { queryKey: ["assignments", "a-1", "report"] });
  });

  it("既不带 questionId 也不带 allQuestions（评语、重试）：只失效前两项，不动 questionAnswers", () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    invalidateGradingAction(client, { assignmentId: "a-1", submissionId: "sub-1" });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy).toHaveBeenNthCalledWith(1, { queryKey: qk.submissionReview("sub-1") });
    expect(spy).toHaveBeenNthCalledWith(2, { queryKey: ["assignments", "a-1", "submissions"] });
  });

  it("allQuestions: true（一键采纳 / 驳回，一次动多道题）：questionAnswers 用不含 questionId 的宽前缀，" +
    "覆盖该作业下任意题目/班级组合的按题目视图缓存（r0 审查 Important #2）", () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    invalidateGradingAction(client, { assignmentId: "a-1", submissionId: "sub-1", allQuestions: true });
    expect(spy).toHaveBeenCalledTimes(5);
    expect(spy).toHaveBeenNthCalledWith(1, { queryKey: qk.submissionReview("sub-1") });
    expect(spy).toHaveBeenNthCalledWith(2, { queryKey: ["assignments", "a-1", "submissions"] });
    expect(spy).toHaveBeenNthCalledWith(3, { queryKey: ["assignments", "a-1", "questions"] });
  });

  it("allQuestions: true 优先于 questionId（两者都给时走宽前缀，不会同时失效两条）", () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    invalidateGradingAction(client, {
      assignmentId: "a-1",
      submissionId: "sub-1",
      questionId: "q-1",
      allQuestions: true,
    });
    expect(spy).toHaveBeenCalledTimes(5);
    expect(spy).toHaveBeenNthCalledWith(3, { queryKey: ["assignments", "a-1", "questions"] });
  });
});
