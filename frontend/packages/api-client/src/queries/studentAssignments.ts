/**
 * 学生作答查询层（docs/rebuild/13 Task 9，契约 §4.1，`/student/assignments`、`/student/submissions`）：
 *
 *   `fetchMyAssignments()`/`useMyAssignments()`         → GET  /student/assignments                     我的作业列表
 *   `startMySubmission(id)`                              → POST /student/submissions/{id}/start          幂等，assigned → in_progress
 *   `fetchMySubmission(id)`/`useMySubmission(id)`        → GET  /student/submissions/{id}                作答页（剥离答案的题目视图）
 *   `saveMyAnswers(id, body)`                             → PUT  /student/submissions/{id}/answers         草稿自动保存
 *   `confirmAnswerImage(id, questionId, body)`            → POST /student/submissions/{id}/answers/{questionId}/images   确认已上传的照片
 *   `removeAnswerImage(id, questionId, key)`              → DELETE /student/submissions/{id}/answers/{questionId}/images?key=
 *   `submitMySubmission(id)`                              → POST /student/submissions/{id}/submit         交卷，客观题即时判分
 *   `fetchMyResult(id)`/`useMyResult(id)`                → GET  /student/submissions/{id}/result          非 published 一律 404
 *   `uploadAnswerImage(input)`                            → 组合 `requestUploadTicket` → `submitToTicket` → `confirmAnswerImage`
 *
 * 失效规则（docs/plan/13 Task 9 段落）："学生 `save` 不失效（草稿以本地为准）、`submit` → 失效
 * `qk.myAssignments()`、`qk.mySubmission(id)`"。`start`/确认或删除照片虽然没有在这条规则里点名，
 * 但都会改变服务端状态（`in_progress`/`images` 列表），沿用同一条"改状态就失效 `mySubmission`"
 * 的惯例——只是 `save` 明确豁免（草稿本地为准，避免自动保存的 10 秒周期频繁重取）。
 *
 * `uploadAnswerImage` 需要 `contentType`/`width`/`height`（`ConfirmAnswerImageIn` 必填，宽高须
 * **等于**实际像素）——这些字段任务说明的签名 `uploadAnswerImage(submissionId, questionId, index,
 * blob)` 没有列全，这里按契约补上（`apps/student` 的 `compressImage()` 已经产出这三项，见
 * `features/answering/compressImage.ts`），签名从四个位置参数改成一个具名对象，其余组合逻辑
 * （票据 → 直传 → 确认）与任务说明一致。任何一步失败都抛 `ApiError`（终审 C-I2）：后端信封里的错误
 * （如票据 413 `payload_too_large`、确认 422 `image_*`）的 `code`/`status` 原样保留；断网（`fetch` reject 的
 * `TypeError`，票据与确认是 POST、`apiFetch` 不重试、会原样漏出来）一律包成
 * `ApiError("upload_failed", 0, …, retryable = true)`。两种失败的 `extra` 都带步骤标注：
 * `extra.step` ∈ `ticket`/`upload`/`confirm` 指明断在哪一步；拿到票据之后的失败带 `extra.key`，
 * `extra.uploaded = true`（确认步）表示对象已经传上去、只差确认——调用方对可重试的失败只重做确认。
 *
 * 类型一律从生成的 `components["schemas"]` 取（frontend/CLAUDE.md 硬规则），不手抄。
 */
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetchJson, jsonRequest } from "../http";
import { asUploadError, requestUploadTicket, submitToTicket, type UploadTicket } from "./files";
import { qk } from "./keys";
import type { PracticeSession } from "./practice";

type Schemas = components["schemas"];

export type MyAssignment = Schemas["MyAssignmentOut"];
export type MySubmission = Schemas["MySubmissionOut"];
export type SaveAnswersRequest = Schemas["SaveAnswersIn"];
export type SaveAnswersResult = Schemas["SaveAnswersOut"];
export type ConfirmAnswerImageRequest = Schemas["ConfirmAnswerImageIn"];
export type AnswerResult = Schemas["AnswerOut"];
export type SubmitResult = Schemas["SubmitResultOut"];
export type MyResult = Schemas["MyResultOut"];
export type JoinByCodeResult = Schemas["JoinByCodeOut"];
export type MyRetries = Schemas["RetryOverviewOut"];

function mySubmissionPath(submissionId: string): string {
  return `/student/submissions/${encodeURIComponent(submissionId)}`;
}

/** 注意是 `/student/assignments/{submissionId}/retries`（挂在作业下，不在 `/submissions` 下）。 */
function myRetriesPath(submissionId: string): string {
  return `/student/assignments/${encodeURIComponent(submissionId)}/retries`;
}

function myAnswerImagesPath(submissionId: string, questionId: string): string {
  return `${mySubmissionPath(submissionId)}/answers/${encodeURIComponent(questionId)}/images`;
}

export async function fetchMyAssignments(): Promise<MyAssignment[]> {
  return apiFetchJson<MyAssignment[]>("/student/assignments");
}

/** 凭作业码领一份作业（只拿这一份，不进班级）。码无效 / 已关闭 404 `assignment_code_invalid`；没关联学生档案 404 `student_not_linked`。 */
export async function joinAssignmentByCode(code: string): Promise<JoinByCodeResult> {
  return apiFetchJson<JoinByCodeResult>("/student/assignments/join", jsonRequest({ code }, "POST"));
}

/** 这份作业的重练设置、是否已解锁、历次记录。未解锁也能读（`unlocked = false` + `reason`）。 */
export async function fetchMyRetries(submissionId: string): Promise<MyRetries> {
  return apiFetchJson<MyRetries>(myRetriesPath(submissionId));
}

/** 开一次重练，有没交完的就续做。未解锁 409 `retry_unavailable`（`extra.reason`：disabled / not_submitted / not_revealed）。 */
export async function startMyRetry(submissionId: string): Promise<PracticeSession> {
  return apiFetchJson<PracticeSession>(myRetriesPath(submissionId), { method: "POST" });
}

/** 幂等：已经 `in_progress`（或更靠后）再调一次原样返回当前状态。 */
export async function startMySubmission(submissionId: string): Promise<MySubmission> {
  return apiFetchJson<MySubmission>(`${mySubmissionPath(submissionId)}/start`, { method: "POST" });
}

export async function fetchMySubmission(submissionId: string): Promise<MySubmission> {
  return apiFetchJson<MySubmission>(mySubmissionPath(submissionId));
}

/** 非可写状态 409 `resource_not_writable`；过期 409 `assignment_past_due`；关闭 409 `assignment_closed`。 */
export async function saveMyAnswers(submissionId: string, body: SaveAnswersRequest): Promise<SaveAnswersResult> {
  return apiFetchJson<SaveAnswersResult>(`${mySubmissionPath(submissionId)}/answers`, jsonRequest(body, "PUT"));
}

/** 第 4 张 422 `answer_image_limit`（每题最多 `MAX_IMAGES_PER_ANSWER = 3` 张）。 */
export async function confirmAnswerImage(
  submissionId: string,
  questionId: string,
  body: ConfirmAnswerImageRequest,
): Promise<AnswerResult> {
  return apiFetchJson<AnswerResult>(myAnswerImagesPath(submissionId, questionId), jsonRequest(body, "POST"));
}

export async function removeAnswerImage(
  submissionId: string,
  questionId: string,
  key: string,
): Promise<AnswerResult> {
  return apiFetchJson<AnswerResult>(
    `${myAnswerImagesPath(submissionId, questionId)}?key=${encodeURIComponent(key)}`,
    { method: "DELETE" },
  );
}

/** 重复提交 409 `resource_not_writable`。 */
export async function submitMySubmission(submissionId: string): Promise<SubmitResult> {
  return apiFetchJson<SubmitResult>(`${mySubmissionPath(submissionId)}/submit`, { method: "POST" });
}

/** 非 `published` 一律 404（学生在发布前拿不到任何分数/答案/解析）。 */
export async function fetchMyResult(submissionId: string): Promise<MyResult> {
  return apiFetchJson<MyResult>(`${mySubmissionPath(submissionId)}/result`);
}

export interface UploadAnswerImageInput {
  submissionId: string;
  questionId: string;
  /** 第几张（0 起）——透传给上传票据，服务端按 `submission_image_key` 拼 key。 */
  index: number;
  blob: Blob;
  contentType: string;
  width: number;
  height: number;
  fileName?: string;
}

/** `requestUploadTicket` → `submitToTicket`（直传 MinIO）→ `confirmAnswerImage` 三步的组合。 */
export async function uploadAnswerImage(input: UploadAnswerImageInput): Promise<AnswerResult> {
  let ticket: UploadTicket;
  try {
    ticket = await requestUploadTicket({
      purpose: "submission",
      contentType: input.contentType,
      size: input.blob.size,
      submissionId: input.submissionId,
      questionId: input.questionId,
      index: input.index,
    });
  } catch (reason) {
    throw asUploadError(reason, { step: "ticket", uploaded: false });
  }
  try {
    await submitToTicket(ticket, input.blob, input.fileName);
  } catch (reason) {
    throw asUploadError(reason, { step: "upload", key: ticket.key, uploaded: false });
  }
  try {
    return await confirmAnswerImage(input.submissionId, input.questionId, {
      key: ticket.key,
      contentType: input.contentType,
      width: input.width,
      height: input.height,
    });
  } catch (reason) {
    throw asUploadError(reason, { step: "confirm", key: ticket.key, uploaded: true });
  }
}

export function useMyAssignments() {
  return useQuery({ queryKey: qk.myAssignments(), queryFn: fetchMyAssignments });
}

export function useMySubmission(submissionId: string | null) {
  return useQuery({
    queryKey: qk.mySubmission(submissionId ?? ""),
    queryFn: () => fetchMySubmission(submissionId as string),
    enabled: Boolean(submissionId),
  });
}

export function useMyResult(submissionId: string | null) {
  return useQuery({
    queryKey: qk.myResult(submissionId ?? ""),
    queryFn: () => fetchMyResult(submissionId as string),
    enabled: Boolean(submissionId),
  });
}

/** 失效 `qk.myAssignments()`（列表状态变了）+ `qk.mySubmission(id)`（作答页重取）。 */
export function invalidateMySubmission(queryClient: QueryClient, submissionId: string): void {
  void queryClient.invalidateQueries({ queryKey: qk.myAssignments() });
  void queryClient.invalidateQueries({ queryKey: qk.mySubmission(submissionId) });
}

export function useJoinAssignmentByCode() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (code: string) => joinAssignmentByCode(code),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: qk.myAssignments() }),
  });
}

export function useMyRetries(submissionId: string | null) {
  return useQuery({
    queryKey: qk.myRetries(submissionId ?? ""),
    queryFn: () => fetchMyRetries(submissionId as string),
    enabled: submissionId !== null,
  });
}

export function useStartMyRetry() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (submissionId: string) => startMyRetry(submissionId),
    onSuccess: (_session, submissionId) => void queryClient.invalidateQueries({ queryKey: qk.myRetries(submissionId) }),
  });
}

export function useStartMySubmission() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (submissionId: string) => startMySubmission(submissionId),
    onSuccess: (_result, submissionId) => invalidateMySubmission(queryClient, submissionId),
  });
}

/** 草稿以本地为准，成功后**不**失效任何缓存（10 秒自动保存周期，避免频繁重取）。 */
export function useSaveMyAnswers() {
  return useMutation({
    mutationFn: (input: { submissionId: string; body: SaveAnswersRequest }) =>
      saveMyAnswers(input.submissionId, input.body),
  });
}

export function useConfirmAnswerImage() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { submissionId: string; questionId: string; body: ConfirmAnswerImageRequest }) =>
      confirmAnswerImage(input.submissionId, input.questionId, input.body),
    onSuccess: (_result, variables) => invalidateMySubmission(queryClient, variables.submissionId),
  });
}

export function useRemoveAnswerImage() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { submissionId: string; questionId: string; key: string }) =>
      removeAnswerImage(input.submissionId, input.questionId, input.key),
    onSuccess: (_result, variables) => invalidateMySubmission(queryClient, variables.submissionId),
  });
}

export function useSubmitMySubmission() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (submissionId: string) => submitMySubmission(submissionId),
    onSuccess: (_result, submissionId) => invalidateMySubmission(queryClient, submissionId),
  });
}
