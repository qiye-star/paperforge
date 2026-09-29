/**
 * 批改台测试夹具（只给 `*.test.tsx` 用）：类型全部取自 `@jianti/api-client` 的生成类型，缺省值取「最常见」的形状。
 */
import type {
  AssignmentDetail,
  AssignmentReport,
  GradingQueueStatus,
  QuestionAnswers,
  ScoreResult,
  SubmissionReview,
  SubmissionRow,
} from "@jianti/api-client";

type Item = AssignmentDetail["items"][number];
type AnswerRow = QuestionAnswers["answers"][number];

export function makeScore(over: Partial<ScoreResult> = {}): ScoreResult {
  return {
    score: null,
    gradedBy: null,
    confirmed: false,
    comment: null,
    aiScore: null,
    aiComment: null,
    aiKeyPoints: null,
    aiConfidence: null,
    lowConfidence: false,
    needsReview: true,
    ...over,
  };
}

export function makeItem(over: Partial<Item> & { questionId: string }, snapshot: Partial<Item["snapshot"]> = {}): Item {
  return {
    position: 1,
    maxScore: 5,
    ...over,
    snapshot: {
      analysis: null,
      answer: "A",
      answerStatus: "present",
      assets: [],
      material: null,
      number: "1",
      options: [],
      sectionId: "sec-1",
      stem: "题干",
      tags: [],
      type: "single",
      ...snapshot,
    },
  };
}

export function makeAssignment(over: Partial<AssignmentDetail> = {}): AssignmentDetail {
  return {
    id: "a-1",
    title: "英语单元测试",
    code: "ABCD2345",
    status: "active",
    answerMode: "online",
    dueAt: "2026-09-28T10:00:00Z",
    totalScore: 20,
    partialCreditMultiple: false,
    joinCodeEnabled: true,
    retryEnabled: true,
    retryReveal: "after_published",
    retryQuestionMode: "original",
    classes: [{ id: "c-1", name: "九年级(2)班" }],
    counts: { assigned: 3, inProgress: 1, grading: 0, toReview: 1, reviewed: 1, published: 0 },
    items: [],
    ...over,
  };
}

export function makeRow(over: Partial<SubmissionRow> & { id: string; name: string }): SubmissionRow {
  const { name, ...rest } = over;
  return {
    classId: "c-1",
    className: "九年级(2)班",
    gradingFailed: false,
    lowConfidenceCount: 0,
    pendingCount: 0,
    status: "reviewed",
    student: { id: `stu-${over.id}`, name, studentNo: `09${over.id.slice(-2)}` },
    submittedAt: "2026-09-28T08:00:00Z",
    totalScore: null,
    ...rest,
  };
}

export function makeAnswerRow(
  submissionId: string,
  name: string,
  score: Partial<ScoreResult>,
  answer: Partial<AnswerRow["answer"]> = {},
): AnswerRow {
  return {
    submissionId,
    status: "ai_graded",
    student: { id: `stu-${submissionId}`, name, studentNo: `09${submissionId.slice(-2)}` },
    answer: { answeredAt: null, choiceKeys: null, images: [], text: null, ...answer },
    score: makeScore(score),
  };
}

export function makeReport(over: Partial<AssignmentReport> = {}): AssignmentReport {
  return {
    assignedCount: 3,
    gradedCount: 2,
    classAverageRate: 0.75,
    questions: [],
    students: [],
    tags: [],
    weakQuestionIds: [],
    ...over,
  };
}

export function makeQueue(over: Partial<GradingQueueStatus> = {}): GradingQueueStatus {
  return { paused: false, pauseReason: null, queued: 0, running: 0, failed: 0, ...over };
}

export function makeReview(over: Partial<SubmissionReview> & { id: string }): SubmissionReview {
  return {
    className: "九年级(2)班",
    grading: null,
    items: [],
    status: "ai_graded",
    student: { id: `stu-${over.id}`, name: "陈思远", studentNo: "0912" },
    teacherComment: "",
    totalScore: null,
    ...over,
  };
}
