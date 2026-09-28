/**
 * 批改台查询层（docs/rebuild/13 Task 9，契约 §4.1，`/submissions`）：
 *
 *   `fetchSubmissionForReview(id)`/`useSubmissionForReview(id)` → GET  /submissions/{id}                       批改台单份提交
 *   `setSubmissionScore(id, questionId, body)`                  → PUT  /submissions/{id}/scores/{questionId}    改分/写单题评语
 *   `adoptAiScore(id, questionId)`                               → POST /submissions/{id}/scores/{questionId}/adopt   单题采纳
 *   `adoptAllAiScores(id)`                                       → POST /submissions/{id}/adopt-all              整份一键采纳
 *   `rejectAiScores(id)`                                         → POST /submissions/{id}/reject-ai              驳回全部未确认自动给分
 *   `updateSubmissionComment(id, body)`                          → PATCH /submissions/{id}                       总评语
 *   `retrySubmissionGrading(id)`                                 → POST /submissions/{id}/grading/retry          重新自动给分（运行须是 failed）
 *   `fetchGradingQueue()`/`useGradingQueue()`                    → GET  /queue/grading                            批改队列总览（是否暂停/排队/运行/失败数）
 *   `resumeGradingQueue()`                                        → POST /queue/grading/resume                    恢复本租户批改队列
 *
 * `qk.gradingQueue()` 键此前在 `keys.ts` 占位，T6c 合入后这里补上了两个端点。恢复成功后失效它自己
 * （`GradingQueueOut` 是权威现值，`resumeGradingQueue` 的响应体本身就是恢复后的最新队列状态，照
 * `queue.ts::useResumeQueue` 直接 `setQueryData` 也可以，这里选择失效重取——批改队列不是高频轮询
 * 对象，没有必要为了省一次请求而多维护一条"响应体与查询结果同形"的隐性假设）。
 *
 * 失效规则（docs/plan/13 Task 9 段落）："改分 / 采纳 / 驳回 / 评语 → 失效
 * `qk.submissionReview(id)`、`qk.assignmentSubmissions(aid)`、`qk.questionAnswers(aid, qid)`"。
 * 这几个端点的 URL 都只带 `submissionId`，不带 `assignmentId`/`questionId` 的完整信息（`reject-ai`/
 * `adopt-all`/评语甚至没有 `questionId`），所以每个 mutation 的入参都额外带一个仅用于失效、不进
 * 请求体/路径的 `assignmentId`（调用方——批改台页面——本来就已知道自己在看哪份作业）。有具体
 * `questionId` 的动作（改分、单题采纳）失效该题的 `qk.questionAnswers(aid, qid)`；`adoptAllAiScores`/
 * `rejectAiScores` 一次动多道题、没有单一 `questionId`，改用更宽的前缀 `["assignments", aid,
 * "questions"]`（覆盖该作业下任意 `questionId`/`classId` 组合的按题目视图缓存）——同一份提交里
 * 每道题的分都可能被这两个端点批量改动，只失效"当前打开的那道题"会让其余题目的按题目视图停留在
 * 旧分数上（r0 审查 Important #2）。`updateSubmissionComment`/`retrySubmissionGrading` 不改分，
 * 不需要 `questionAnswers` 这一项。`invalidateGradingAction` 对 `assignmentSubmissions`/
 * `questionAnswers` 都用不含 `classId` 尾参数的前缀数组做部分匹配，一次失效覆盖任意 `classId`
 * 过滤下的缓存条目（`invalidateQueries` 默认 `exact: false`）。
 *
 * 类型一律从生成的 `components["schemas"]` 取（frontend/CLAUDE.md 硬规则），不手抄。
 */
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetchJson, jsonRequest } from "../http";
import { qk } from "./keys";

type Schemas = components["schemas"];

export type SubmissionReview = Schemas["SubmissionReviewOut"];
export type SetScoreRequest = Schemas["SetScoreIn"];
export type ScoreResult = Schemas["ScoreOut"];
// `AdoptedOut` 的类型别名 `AdoptedResult` 已由 `assignments.ts`（`adoptQuestionAiScores` 复用同一
// 生成 schema）导出——两个模块都经 `queries/index.ts` 的 `export *` 汇总，同名类型重复导出会撞
// TS2308；这里直接引用生成类型，不重复声明别名。
export type RejectedResult = Schemas["RejectedOut"];
export type UpdateSubmissionCommentRequest = Schemas["UpdateSubmissionCommentIn"];
export type RetryGradingResult = Schemas["RetryGradingOut"];
export type GradingQueueStatus = Schemas["GradingQueueOut"];

function submissionPath(submissionId: string): string {
  return `/submissions/${encodeURIComponent(submissionId)}`;
}

export async function fetchSubmissionForReview(submissionId: string): Promise<SubmissionReview> {
  return apiFetchJson<SubmissionReview>(submissionPath(submissionId));
}

/** `0 ≤ score ≤ maxScore`、0.5 的整数倍，否则 422；作业关闭 409 `assignment_closed`。 */
export async function setSubmissionScore(
  submissionId: string,
  questionId: string,
  body: SetScoreRequest,
): Promise<ScoreResult> {
  return apiFetchJson<ScoreResult>(
    `${submissionPath(submissionId)}/scores/${encodeURIComponent(questionId)}`,
    jsonRequest(body, "PUT"),
  );
}

/** 该题没有自动给分 422 `validation_failed`。 */
export async function adoptAiScore(submissionId: string, questionId: string): Promise<ScoreResult> {
  return apiFetchJson<ScoreResult>(
    `${submissionPath(submissionId)}/scores/${encodeURIComponent(questionId)}/adopt`,
    { method: "POST" },
  );
}

export async function adoptAllAiScores(submissionId: string): Promise<Schemas["AdoptedOut"]> {
  return apiFetchJson<Schemas["AdoptedOut"]>(`${submissionPath(submissionId)}/adopt-all`, { method: "POST" });
}

/** R2：把未确认的 `graded_by=ai` 行的 `score` 置 NULL（`ai_*` 保留）。 */
export async function rejectAiScores(submissionId: string): Promise<RejectedResult> {
  return apiFetchJson<RejectedResult>(`${submissionPath(submissionId)}/reject-ai`, { method: "POST" });
}

export async function updateSubmissionComment(
  submissionId: string,
  body: UpdateSubmissionCommentRequest,
): Promise<SubmissionReview> {
  return apiFetchJson<SubmissionReview>(submissionPath(submissionId), jsonRequest(body, "PATCH"));
}

/** 运行不是 `failed` → 409 `resource_not_writable`。 */
export async function retrySubmissionGrading(submissionId: string): Promise<RetryGradingResult> {
  return apiFetchJson<RetryGradingResult>(`${submissionPath(submissionId)}/grading/retry`, { method: "POST" });
}

export async function fetchGradingQueue(): Promise<GradingQueueStatus> {
  return apiFetchJson<GradingQueueStatus>("/queue/grading");
}

/** 恢复本租户批改队列（连续 3 次运行失败会被熔断暂停，R20）。 */
export async function resumeGradingQueue(): Promise<GradingQueueStatus> {
  return apiFetchJson<GradingQueueStatus>("/queue/grading/resume", { method: "POST" });
}

export function useSubmissionForReview(submissionId: string | null) {
  return useQuery({
    queryKey: qk.submissionReview(submissionId ?? ""),
    queryFn: () => fetchSubmissionForReview(submissionId as string),
    enabled: Boolean(submissionId),
  });
}

/**
 * 批改动作共用的失效目标。`allQuestions: true`（`adoptAllAiScores`/`rejectAiScores`，一次动多道题）
 * 用不含 `questionId` 尾段的前缀 `["assignments", aid, "questions"]`，覆盖该作业下每道题的按题目
 * 视图；给了具体 `questionId`（改分、单题采纳）只失效那一道题；两者都没给（评语、重试）不失效这
 * 一项——`updateSubmissionComment`/`retrySubmissionGrading` 不改分，不影响按题目视图。导出成纯函数
 * 是为了能用真 `QueryClient` + `vi.spyOn` 独立单测。
 */
export function invalidateGradingAction(
  queryClient: QueryClient,
  target: { assignmentId: string; submissionId: string; questionId?: string; allQuestions?: boolean },
): Promise<void> {
  const pending: Array<Promise<void>> = [
    queryClient.invalidateQueries({ queryKey: qk.submissionReview(target.submissionId) }),
    queryClient.invalidateQueries({ queryKey: ["assignments", target.assignmentId, "submissions"] }),
  ];
  if (target.allQuestions) {
    pending.push(queryClient.invalidateQueries({ queryKey: ["assignments", target.assignmentId, "questions"] }));
  } else if (target.questionId) {
    pending.push(
      queryClient.invalidateQueries({
        queryKey: ["assignments", target.assignmentId, "questions", target.questionId, "answers"],
      }),
    );
  }
  // 13 Phase B（M2）：动了分数的动作还会改变作业详情里的计数（`counts.toReview`/`reviewed`）与班级报表——
  // 详情只失效它自己那一条（`exact`，不连带上面已经处理过的子键），报表按前缀覆盖任意 `classId`。
  if (target.allQuestions || target.questionId) {
    pending.push(queryClient.invalidateQueries({ queryKey: qk.assignment(target.assignmentId), exact: true }));
    pending.push(queryClient.invalidateQueries({ queryKey: ["assignments", target.assignmentId, "report"] }));
  }
  // 13 审查 M4：返回「失效 + 活跃查询重取」全部完成的 Promise；mutation 的 `onSuccess` 把它 return 出去，
  // `mutateAsync` 就会等到重取回来才 resolve——调用方的进行中状态因此能一直持续到新数据到手，
  // 不会出现「请求已回、界面还是旧值」的空窗让老师二次点击。`invalidateQueries` 默认不因重取失败而 reject。
  return Promise.all(pending).then(() => undefined);
}

export function useSetSubmissionScore() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { submissionId: string; questionId: string; assignmentId: string; body: SetScoreRequest }) =>
      setSubmissionScore(input.submissionId, input.questionId, input.body),
    onSuccess: (_result, variables) =>
      invalidateGradingAction(queryClient, {
        assignmentId: variables.assignmentId,
        submissionId: variables.submissionId,
        questionId: variables.questionId,
      }),
  });
}

export function useAdoptAiScore() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { submissionId: string; questionId: string; assignmentId: string }) =>
      adoptAiScore(input.submissionId, input.questionId),
    onSuccess: (_result, variables) =>
      invalidateGradingAction(queryClient, {
        assignmentId: variables.assignmentId,
        submissionId: variables.submissionId,
        questionId: variables.questionId,
      }),
  });
}

export function useAdoptAllAiScores() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { submissionId: string; assignmentId: string }) => adoptAllAiScores(input.submissionId),
    onSuccess: (_result, variables) =>
      invalidateGradingAction(queryClient, {
        assignmentId: variables.assignmentId,
        submissionId: variables.submissionId,
        allQuestions: true,
      }),
  });
}

export function useRejectAiScores() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { submissionId: string; assignmentId: string }) => rejectAiScores(input.submissionId),
    onSuccess: (_result, variables) =>
      invalidateGradingAction(queryClient, {
        assignmentId: variables.assignmentId,
        submissionId: variables.submissionId,
        allQuestions: true,
      }),
  });
}

export function useUpdateSubmissionComment() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { submissionId: string; assignmentId: string; teacherComment: string }) =>
      updateSubmissionComment(input.submissionId, { teacherComment: input.teacherComment }),
    onSuccess: (_result, variables) =>
      invalidateGradingAction(queryClient, {
        assignmentId: variables.assignmentId,
        submissionId: variables.submissionId,
      }),
  });
}

export function useRetrySubmissionGrading() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { submissionId: string; assignmentId: string }) =>
      retrySubmissionGrading(input.submissionId),
    onSuccess: (_result, variables) =>
      Promise.all([
        invalidateGradingAction(queryClient, {
          assignmentId: variables.assignmentId,
          submissionId: variables.submissionId,
        }),
        // 13 Phase B（M2）：重新入队会改变批改队列的排队 / 失败计数。
        invalidateGradingQueue(queryClient),
      ]),
  });
}

export function useGradingQueue() {
  return useQuery({ queryKey: qk.gradingQueue(), queryFn: fetchGradingQueue });
}

/** 导出成纯函数以便用真 `QueryClient` + `vi.spyOn` 独立单测（同 `invalidateGradingAction` 的取舍）。 */
export function invalidateGradingQueue(queryClient: QueryClient): Promise<void> {
  return queryClient.invalidateQueries({ queryKey: qk.gradingQueue() });
}

export function useResumeGradingQueue() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => resumeGradingQueue(),
    onSuccess: () => invalidateGradingQueue(queryClient),
  });
}
