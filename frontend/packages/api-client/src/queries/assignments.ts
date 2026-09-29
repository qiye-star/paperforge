/**
 * 作业读写查询层（docs/rebuild/13 Task 9，契约 §4.1）：
 *
 *   `previewAssignment(paperId)`/`useAssignmentPreview(paperId)` → GET  /assignments/preview           布置前预览（无答案题数等）
 *   `fetchAssignments(filters)`/`useAssignments(filters)`        → GET  /assignments                    分页列表（status/page/pageSize/sort）
 *   `createAssignment(body)`                                     → POST /assignments                    布置；无答案题需 `acknowledgeMissingAnswers`
 *   `fetchAssignment(id)`/`useAssignment(id)`                     → GET  /assignments/{id}                详情（含题目快照）
 *   `closeAssignment(id)` / `reopenAssignment(id)`                → POST /assignments/{id}/close · /reopen
 *   `setAssignmentJoinCode(id, enabled)`                          → PUT  /assignments/{id}/join-code      开 / 关学生凭作业码领作业
 *   `setAssignmentRetrySettings(id, body)`                        → PUT  /assignments/{id}/retry-settings  交后重练：开关 / 答案何时公布 / 原题·换题
 *   `fetchAssignmentRetries(id, classId?)`/`useAssignmentRetries`  → GET  /assignments/{id}/retries       重练汇总（每名学生一行；练习成绩不计入作业成绩）
 *   `fetchAssignmentRetryQuestions(id, classId?)`/`use…`          → GET  /assignments/{id}/retries/questions   每题重练正确率
 *   `fetchAssignmentStudentRetries(id, studentId)`/`use…`         → GET  /assignments/{id}/retries/students/{studentId}   某学生逐次逐题
 *   `fetchAssignmentReport(id, classId?)`/`useAssignmentReport`   → GET  /assignments/{id}/report         班级报表
 *   `fetchAssignmentSubmissions(id, classId?)`/`useAssignmentSubmissions` → GET /assignments/{id}/submissions   提交列表
 *   `fetchQuestionAnswers(id, questionId, classId?)`/`useQuestionAnswers` → GET /assignments/{id}/questions/{questionId}/answers   按题目视图
 *   `adoptQuestionAiScores(id, questionId)`                      → POST /assignments/{id}/questions/{questionId}/adopt   整题一键采纳
 *   `publishAssignment(id, body?)`                                → POST /assignments/{id}/publish        缺省发布任教班级全部 `reviewed`
 *
 * 失效规则（docs/plan/13 Task 9 段落）：布置/开关/整题采纳/发布都改动列表与该作业下的一切
 * 派生视图（详情/报表/提交列表/按题目视图），一律失效字面量前缀 `["assignments"]`——这个前缀
 * 同时覆盖 `qk.assignments(filters)`（列表）与 `qk.assignment(id)`/`qk.assignmentReport(id,…)`/
 * `qk.assignmentSubmissions(id,…)`/`qk.questionAnswers(id,…)`（都以 `["assignments", id, …]`
 * 开头），因此"发布 → 失效该作业全部 + `qk.assignments()`"这条规则用一次广义失效即可满足，
 * 不需要拆成两次调用（照 `papers.ts`/`questionBulk.ts` 的既有取舍）。
 *
 * 类型一律从生成的 `components["schemas"]`/`operations` 取（frontend/CLAUDE.md 硬规则），不手抄。
 */
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";

import type { components, operations } from "../generated/schema";
import { apiFetchJson, jsonRequest } from "../http";
import { qk } from "./keys";

type Schemas = components["schemas"];

export type AssignmentSummary = Schemas["AssignmentSummaryOut"];
export type AssignmentDetail = Schemas["AssignmentDetailOut"];
export type AssignmentPreview = Schemas["AssignmentPreviewOut"];
export type AssignmentReport = Schemas["AssignmentReportOut"];
export type AssignmentCreateRequest = Schemas["AssignmentCreateIn"];
export type RetrySettingsRequest = Schemas["RetrySettingsIn"];
export type RetryStudentRow = Schemas["RetryStudentRowOut"];
export type RetryQuestionStat = Schemas["RetryQuestionStatOut"];
export type RetryStudentDetail = Schemas["RetryStudentDetailOut"];
export type SubmissionRow = Schemas["SubmissionRowOut"];
export type QuestionAnswers = Schemas["QuestionAnswersOut"];
export type AdoptedResult = Schemas["AdoptedOut"];
export type PublishRequest = Schemas["PublishIn"];
export type PublishResult = Schemas["PublishOut"];
export type AssignmentPage = Schemas["Page_AssignmentSummaryOut_"];

/** `GET /assignments` 的查询参数——`status`/`page`/`pageSize`/`sort`。 */
export type AssignmentFilters = NonNullable<operations["listAssignments"]["parameters"]["query"]>;

function assignmentPath(assignmentId: string): string {
  return `/assignments/${encodeURIComponent(assignmentId)}`;
}

function queryString(params: Record<string, unknown>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") search.set(key, String(value));
  }
  const s = search.toString();
  return s ? `?${s}` : "";
}

export async function fetchAssignments(filters: AssignmentFilters = {}): Promise<AssignmentPage> {
  return apiFetchJson<AssignmentPage>(`/assignments${queryString(filters)}`);
}

/** 空卷 422 `validation_failed`；有无答案题且未 `acknowledgeMissingAnswers` → 409 `assignment_missing_answers`。 */
export async function createAssignment(body: AssignmentCreateRequest): Promise<AssignmentSummary> {
  return apiFetchJson<AssignmentSummary>("/assignments", jsonRequest(body, "POST"));
}

export async function fetchAssignmentPreview(paperId: string): Promise<AssignmentPreview> {
  return apiFetchJson<AssignmentPreview>(`/assignments/preview?paperId=${encodeURIComponent(paperId)}`);
}

export async function fetchAssignment(assignmentId: string): Promise<AssignmentDetail> {
  return apiFetchJson<AssignmentDetail>(assignmentPath(assignmentId));
}

export async function closeAssignment(assignmentId: string): Promise<AssignmentSummary> {
  return apiFetchJson<AssignmentSummary>(`${assignmentPath(assignmentId)}/close`, { method: "POST" });
}

export async function reopenAssignment(assignmentId: string): Promise<AssignmentSummary> {
  return apiFetchJson<AssignmentSummary>(`${assignmentPath(assignmentId)}/reopen`, { method: "POST" });
}

export async function setAssignmentJoinCode(assignmentId: string, enabled: boolean): Promise<AssignmentSummary> {
  return apiFetchJson<AssignmentSummary>(`${assignmentPath(assignmentId)}/join-code`, jsonRequest({ enabled }, "PUT"));
}

export async function setAssignmentRetrySettings(
  assignmentId: string,
  body: RetrySettingsRequest,
): Promise<AssignmentSummary> {
  return apiFetchJson<AssignmentSummary>(`${assignmentPath(assignmentId)}/retry-settings`, jsonRequest(body, "PUT"));
}

export async function fetchAssignmentRetries(assignmentId: string, classId?: string | null): Promise<RetryStudentRow[]> {
  return apiFetchJson<RetryStudentRow[]>(`${assignmentPath(assignmentId)}/retries${queryString({ classId })}`);
}

export async function fetchAssignmentRetryQuestions(
  assignmentId: string,
  classId?: string | null,
): Promise<RetryQuestionStat[]> {
  return apiFetchJson<RetryQuestionStat[]>(`${assignmentPath(assignmentId)}/retries/questions${queryString({ classId })}`);
}

export async function fetchAssignmentStudentRetries(
  assignmentId: string,
  studentId: string,
): Promise<RetryStudentDetail> {
  return apiFetchJson<RetryStudentDetail>(
    `${assignmentPath(assignmentId)}/retries/students/${encodeURIComponent(studentId)}`,
  );
}

export async function fetchAssignmentReport(assignmentId: string, classId?: string | null): Promise<AssignmentReport> {
  return apiFetchJson<AssignmentReport>(`${assignmentPath(assignmentId)}/report${queryString({ classId })}`);
}

export async function fetchAssignmentSubmissions(
  assignmentId: string,
  classId?: string | null,
): Promise<SubmissionRow[]> {
  return apiFetchJson<SubmissionRow[]>(`${assignmentPath(assignmentId)}/submissions${queryString({ classId })}`);
}

export async function fetchQuestionAnswers(
  assignmentId: string,
  questionId: string,
  classId?: string | null,
): Promise<QuestionAnswers> {
  return apiFetchJson<QuestionAnswers>(
    `${assignmentPath(assignmentId)}/questions/${encodeURIComponent(questionId)}/answers${queryString({ classId })}`,
  );
}

/** 整题一键采纳该题全部未确认的自动给分（R2）。 */
export async function adoptQuestionAiScores(assignmentId: string, questionId: string): Promise<AdoptedResult> {
  return apiFetchJson<AdoptedResult>(
    `${assignmentPath(assignmentId)}/questions/${encodeURIComponent(questionId)}/adopt`,
    { method: "POST" },
  );
}

/** `submissionIds` 缺省 = 任教班级里这份作业还没发布的全部 `reviewed` 提交；未 `reviewed` 的跳过，不整批失败。 */
export async function publishAssignment(assignmentId: string, body: PublishRequest = {}): Promise<PublishResult> {
  return apiFetchJson<PublishResult>(`${assignmentPath(assignmentId)}/publish`, jsonRequest(body, "POST"));
}

export function useAssignments(filters: AssignmentFilters = {}) {
  return useQuery({ queryKey: qk.assignments(filters), queryFn: () => fetchAssignments(filters) });
}

export function useAssignmentPreview(paperId: string | null) {
  return useQuery({
    queryKey: qk.assignmentPreview(paperId ?? ""),
    queryFn: () => fetchAssignmentPreview(paperId as string),
    enabled: Boolean(paperId),
  });
}

export function useAssignment(assignmentId: string | null) {
  return useQuery({
    queryKey: qk.assignment(assignmentId ?? ""),
    queryFn: () => fetchAssignment(assignmentId as string),
    enabled: Boolean(assignmentId),
  });
}

export function useAssignmentReport(assignmentId: string | null, classId?: string | null) {
  return useQuery({
    queryKey: qk.assignmentReport(assignmentId ?? "", classId),
    queryFn: () => fetchAssignmentReport(assignmentId as string, classId),
    enabled: Boolean(assignmentId),
  });
}

export function useAssignmentSubmissions(assignmentId: string | null, classId?: string | null) {
  return useQuery({
    queryKey: qk.assignmentSubmissions(assignmentId ?? "", classId),
    queryFn: () => fetchAssignmentSubmissions(assignmentId as string, classId),
    enabled: Boolean(assignmentId),
  });
}

export function useQuestionAnswers(assignmentId: string | null, questionId: string | null, classId?: string | null) {
  return useQuery({
    queryKey: qk.questionAnswers(assignmentId ?? "", questionId ?? "", classId),
    queryFn: () => fetchQuestionAnswers(assignmentId as string, questionId as string, classId),
    enabled: Boolean(assignmentId) && Boolean(questionId),
  });
}

/**
 * 作业域写操作共用的失效目标：字面量前缀 `["assignments"]`。导出成纯函数是为了能用真
 * `QueryClient` + `vi.spyOn` 独立单测（照 `papers.ts::invalidatePapers` 的既有取舍）。
 */
export function invalidateAssignments(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: ["assignments"] });
  // 13 Phase B（M1）：整题采纳 / 发布也改了批改台单份提交视图（`qk.submissionReview(id)` = `["submissions", id]`），
  // 这些动作一次动多份提交，按前缀全部失效，不再等 30 秒 staleTime。
  void queryClient.invalidateQueries({ queryKey: ["submissions"] });
}

export function useCreateAssignment() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: AssignmentCreateRequest) => createAssignment(body),
    onSuccess: () => invalidateAssignments(queryClient),
  });
}

export function useCloseAssignment() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (assignmentId: string) => closeAssignment(assignmentId),
    onSuccess: () => invalidateAssignments(queryClient),
  });
}

export function useReopenAssignment() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (assignmentId: string) => reopenAssignment(assignmentId),
    onSuccess: () => invalidateAssignments(queryClient),
  });
}

export function useSetAssignmentJoinCode() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { assignmentId: string; enabled: boolean }) =>
      setAssignmentJoinCode(input.assignmentId, input.enabled),
    onSuccess: () => invalidateAssignments(queryClient),
  });
}

export function useSetAssignmentRetrySettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { assignmentId: string; settings: RetrySettingsRequest }) =>
      setAssignmentRetrySettings(input.assignmentId, input.settings),
    onSuccess: () => invalidateAssignments(queryClient),
  });
}

export function useAssignmentRetries(assignmentId: string | null, classId?: string | null) {
  return useQuery({
    queryKey: qk.assignmentRetries(assignmentId ?? "", classId),
    queryFn: () => fetchAssignmentRetries(assignmentId as string, classId),
    enabled: assignmentId !== null,
  });
}

export function useAssignmentRetryQuestions(assignmentId: string | null, classId?: string | null) {
  return useQuery({
    queryKey: qk.assignmentRetryQuestions(assignmentId ?? "", classId),
    queryFn: () => fetchAssignmentRetryQuestions(assignmentId as string, classId),
    enabled: assignmentId !== null,
  });
}

export function useAssignmentStudentRetries(assignmentId: string | null, studentId: string | null) {
  return useQuery({
    queryKey: qk.assignmentStudentRetries(assignmentId ?? "", studentId ?? ""),
    queryFn: () => fetchAssignmentStudentRetries(assignmentId as string, studentId as string),
    enabled: assignmentId !== null && studentId !== null,
  });
}

export function useAdoptQuestionAiScores() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { assignmentId: string; questionId: string }) =>
      adoptQuestionAiScores(input.assignmentId, input.questionId),
    onSuccess: () => invalidateAssignments(queryClient),
  });
}

export function usePublishAssignment() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { assignmentId: string; body?: PublishRequest }) =>
      publishAssignment(input.assignmentId, input.body),
    onSuccess: () => invalidateAssignments(queryClient),
  });
}
