/**
 * 审核台的取数与落库层 —— docs/plan/10 §3.8/§3.9/§3.10。
 *
 * 为什么在 `features/review/` 而不是 `packages/api-client/queries/`：本阶段的落地范围把审核台
 * 的所有端点收在 `features/review/**` 这一个可改动面里（T18 的硬约束），而这些端点**只有审核台
 * 用**——上传台用的是 `documents/queue/files/models` 四个模块。仍然全部走 `apiFetch`/
 * `apiFetchJson`/`jsonRequest`（`@jianti/api-client` 的通用封装），所以鉴权、`/api` 前缀、
 * RFC7807 错误、幂等重试这些契约行为一条都没绕过——只是 hook 的安放位置不同。
 *
 * ## 失效策略（docs/plan/10 §3.9）
 *
 * 每个落库 mutation 成功后都失效 `qk.documentReview(documentId)`：审核台的状态是 reducer 持有
 * 的，服务端回执里的数字/序号（region id、position、服务端算出来的统计）只有重新取一次才对得上。
 * 取回的数据由 `ReviewPage` 用 `MERGE_SERVER_QUESTIONS` 合并（脏题保留本地版本，见 §3.2），
 * **不是** `HYDRATE`——`HYDRATE` 会把选中项、当前页、缩放全部重置回第一题。
 *
 * 会改动**整份文档**的 mutation（`approve`/`delete`/`batch-update`）额外失效 `qk.documents()`：
 * 上传台的文档列表（状态、题目数、进度）跟着变。删除资产 / 改框选只影响本题，不失效列表。
 *
 * ## 为什么有的端点用 `apiFetch` 而不是 `apiFetchJson`
 *
 * `DELETE /questions/{id}/assets/{asset_id}` 是 204 无正文。`apiFetchJson` 会无条件
 * `response.json()`，在 204 上抛 `SyntaxError`（`http.ts` 只保证 `apiFetch` 对 204 安全）。
 * 这是全文件唯一一处不解析正文的调用，注释留在那个函数上。
 *
 * ## 错误转换
 *
 * `toReviewApiError` 把 `ApiError` 投影成 reducer 的 `ReviewApiError`（只留 `code`/`detail`/
 * `extra`）。业务分支一律看 `code`（`review_not_ready`/`page_content_locked`/
 * `duplicate_question_number`/`conflict`/`document_has_referenced_questions`），**绝不**匹配
 * `detail` 文案（frontend/CLAUDE.md 硬规则 2）。
 */

import { useCallback } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import {
  ApiError,
  apiFetch,
  apiFetchJson,
  jsonRequest,
  qk,
  type components,
} from "@jianti/api-client";

import type { ReviewApiError } from "./reviewMachine";

type DocumentReviewOut = components["schemas"]["DocumentReviewOut"];
type QuestionPatchRequest = components["schemas"]["QuestionPatchRequest"];
type QuestionOut = components["schemas"]["QuestionOut"];
type BatchUpdateQuestionsRequest = components["schemas"]["BatchUpdateQuestionsRequest"];
type BatchUpdateQuestionsResult = components["schemas"]["BatchUpdateQuestionsResult"];
type QuestionRegionsUpdateRequest = components["schemas"]["QuestionRegionsUpdateRequest"];
type QuestionRegionsOut = components["schemas"]["QuestionRegionsOut"];
type ManualQuestionCreateRequest = components["schemas"]["ManualQuestionCreateRequest"];
type QuestionReExtractOut = components["schemas"]["QuestionReExtractOut"];
type DocumentSectionPatchRequest = components["schemas"]["DocumentSectionPatchRequest"];
type DocumentSectionOut = components["schemas"]["DocumentSectionOut"];
type ApproveDocumentResult = components["schemas"]["ApproveDocumentResult"];
type DeleteDocumentRequest = components["schemas"]["DeleteDocumentRequest"];
type DeleteDocumentResult = components["schemas"]["DeleteDocumentResult"];

// ---------------------------------------------------------------------------
// 路径（相对约定，**不带** `/api` 前缀——由 `apiFetch` 补，见 http.ts）
// ---------------------------------------------------------------------------

function documentBase(documentId: string): string {
  return `/documents/${encodeURIComponent(documentId)}`;
}

function questionBase(questionId: string): string {
  return `/questions/${encodeURIComponent(questionId)}`;
}

export function documentReviewPath(documentId: string): string {
  return `${documentBase(documentId)}/review`;
}

export function documentQuestionsPath(documentId: string): string {
  return `${documentBase(documentId)}/questions`;
}

export function documentApprovePath(documentId: string): string {
  return `${documentBase(documentId)}/approve`;
}

export function documentDeletePath(documentId: string): string {
  return `${documentBase(documentId)}/delete`;
}

export function documentSectionPath(documentId: string, sectionId: string): string {
  return `${documentBase(documentId)}/sections/${encodeURIComponent(sectionId)}`;
}

export function questionPath(questionId: string): string {
  return questionBase(questionId);
}

export function questionRegionsPath(questionId: string): string {
  return `${questionBase(questionId)}/regions`;
}

export function questionAssetPath(questionId: string, assetId: string): string {
  return `${questionBase(questionId)}/assets/${encodeURIComponent(assetId)}`;
}

export function questionReExtractPath(questionId: string): string {
  return `${questionBase(questionId)}/re-extract`;
}

/** `POST /questions/batch-update`——批量采纳/批量移出题库的唯一落库入口（R22）。 */
export const BATCH_UPDATE_PATH = "/questions/batch-update";

// ---------------------------------------------------------------------------
// 错误
// ---------------------------------------------------------------------------

/** 终态错误：文档不存在（404）或跨租户（403）。重试改变不了结论，只会拖慢 404 的呈现。 */
export function isMissingDocumentError(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 404 || error.status === 403);
}

/** `ApiError` → reducer 的 `ReviewApiError`（只保留机器可读字段）。 */
export function toReviewApiError(error: unknown): ReviewApiError {
  if (error instanceof ApiError) {
    return { code: error.code, detail: error.detail, extra: error.extra };
  }
  return {
    code: "unknown_error",
    detail: error instanceof Error ? error.message : "请求失败",
    extra: {},
  };
}

// ---------------------------------------------------------------------------
// 请求函数
// ---------------------------------------------------------------------------

export async function fetchDocumentReview(documentId: string): Promise<DocumentReviewOut> {
  return apiFetchJson<DocumentReviewOut>(documentReviewPath(documentId));
}

export async function patchQuestion(
  questionId: string,
  body: QuestionPatchRequest,
): Promise<QuestionOut> {
  return apiFetchJson<QuestionOut>(questionPath(questionId), jsonRequest(body, "PATCH"));
}

export async function batchUpdateQuestions(
  body: BatchUpdateQuestionsRequest,
): Promise<BatchUpdateQuestionsResult> {
  return apiFetchJson<BatchUpdateQuestionsResult>(BATCH_UPDATE_PATH, jsonRequest(body));
}

export async function updateQuestionRegions(
  questionId: string,
  body: QuestionRegionsUpdateRequest,
): Promise<QuestionRegionsOut> {
  return apiFetchJson<QuestionRegionsOut>(questionRegionsPath(questionId), jsonRequest(body, "PUT"));
}

export async function updateQuestionAsset(
  questionId: string,
  assetId: string,
  body: components["schemas"]["QuestionAssetPatchRequest"],
): Promise<components["schemas"]["QuestionAssetOut"]> {
  return apiFetchJson<components["schemas"]["QuestionAssetOut"]>(
    questionAssetPath(questionId, assetId),
    jsonRequest(body, "PATCH"),
  );
}

/**
 * `DELETE /questions/{id}/assets/{asset_id}` —— 204 无正文。
 * 这里是全文件唯一不解析正文的调用：`apiFetchJson` 会在 204 上 `response.json()` 抛
 * `SyntaxError`，所以必须用 `apiFetch`（`http.ts` 明确保证它对 204 安全）。
 */
export async function deleteQuestionAsset(questionId: string, assetId: string): Promise<void> {
  await apiFetch(questionAssetPath(questionId, assetId), { method: "DELETE" });
}

export async function createManualQuestion(
  documentId: string,
  body: ManualQuestionCreateRequest,
): Promise<QuestionOut> {
  return apiFetchJson<QuestionOut>(documentQuestionsPath(documentId), jsonRequest(body));
}

export async function reExtractQuestion(questionId: string): Promise<QuestionReExtractOut> {
  return apiFetchJson<QuestionReExtractOut>(questionReExtractPath(questionId), jsonRequest({}));
}

export async function patchDocumentSection(
  documentId: string,
  sectionId: string,
  body: DocumentSectionPatchRequest,
): Promise<DocumentSectionOut> {
  return apiFetchJson<DocumentSectionOut>(
    documentSectionPath(documentId, sectionId),
    jsonRequest(body, "PATCH"),
  );
}

export async function approveDocument(documentId: string): Promise<ApproveDocumentResult> {
  return apiFetchJson<ApproveDocumentResult>(documentApprovePath(documentId), jsonRequest({}));
}

export async function deleteDocument(
  documentId: string,
  body: DeleteDocumentRequest,
): Promise<DeleteDocumentResult> {
  return apiFetchJson<DeleteDocumentResult>(documentDeletePath(documentId), jsonRequest(body));
}

// ---------------------------------------------------------------------------
// 查询 / 变更 hook
// ---------------------------------------------------------------------------

/**
 * 审核页的取数（`GET /documents/{id}/review`）。404/403 是终态，不重试。
 *
 * `refetchInterval` 是**签名 URL 的保鲜**：`GET …/review` 把每一张页面图/题图的 URL 都签成
 * 300 秒有效（后端 TTL 固定，前端不去改它），教师在一页上停留超过 5 分钟再点开某张图就会拿到
 * 一个已过期的链接。240 秒（< 300s）定时重取把这个窗口压在 TTL 之内，且重取走
 * `MERGE_SERVER_QUESTIONS`——脏题保留本地版本、选中项/当前页/缩放/滚动位置都不动，所以它不会
 * 打断正在进行的编辑。窗口重新聚焦时 TanStack 默认还会再取一次（`refetchOnWindowFocus`），
 * 覆盖"切走再回来"这另一种过期场景。**不调大后端 TTL**：那是把问题推给 URL 的生命周期。
 */
export function useDocumentReview(documentId: string) {
  return useQuery({
    queryKey: qk.documentReview(documentId),
    queryFn: () => fetchDocumentReview(documentId),
    enabled: Boolean(documentId),
    refetchInterval: 240_000,
    retry: (failureCount, error) => !isMissingDocumentError(error) && failureCount < 1,
  });
}

/** 失效审核查询 + 文档列表（文档级统计/状态变了，上传台的列表也跟着变）。 */
function useInvalidateReview(documentId: string, withDocuments: boolean) {
  const queryClient = useQueryClient();
  return useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: qk.documentReview(documentId) });
    if (withDocuments) void queryClient.invalidateQueries({ queryKey: qk.documents() });
  }, [queryClient, documentId, withDocuments]);
}

/** 单题保存：`PATCH /questions/{id}`（调用方只传脏字段）。 */
export function useSaveQuestion(documentId: string) {
  const invalidate = useInvalidateReview(documentId, false);
  return useMutation({
    mutationFn: (input: { questionId: string; body: QuestionPatchRequest }) =>
      patchQuestion(input.questionId, input.body),
    onSuccess: () => invalidate(),
  });
}

/**
 * 批量保存：`POST /questions/batch-update`——一次请求承载逐题异构的 updates（R22）。
 * 「采纳全部」与「一批脏题」都只走这一条，绝不退化成 N 次 `PATCH /questions/{id}`。
 */
export function useBatchUpdateQuestions(documentId: string) {
  const invalidate = useInvalidateReview(documentId, true);
  return useMutation({
    mutationFn: (body: BatchUpdateQuestionsRequest) => batchUpdateQuestions(body),
    onSuccess: () => invalidate(),
  });
}

/** 整体替换一题的框选：`PUT /questions/{id}/regions`。 */
export function useUpdateQuestionRegions(documentId: string) {
  const invalidate = useInvalidateReview(documentId, false);
  return useMutation({
    mutationFn: (input: { questionId: string; body: QuestionRegionsUpdateRequest }) =>
      updateQuestionRegions(input.questionId, input.body),
    onSuccess: () => invalidate(),
  });
}

/** 删除一张题图：`DELETE /questions/{id}/assets/{asset_id}`（204）。 */
export function useDeleteQuestionAsset(documentId: string) {
  const invalidate = useInvalidateReview(documentId, false);
  return useMutation({
    mutationFn: (input: { questionId: string; assetId: string }) =>
      deleteQuestionAsset(input.questionId, input.assetId),
    onSuccess: () => invalidate(),
  });
}

/** 改一张题图的用途/绑定字母/位置：`PATCH /questions/{id}/assets/{asset_id}`。 */
export function useUpdateQuestionAsset(documentId: string) {
  const invalidate = useInvalidateReview(documentId, false);
  return useMutation({
    mutationFn: (input: {
      questionId: string;
      assetId: string;
      body: components["schemas"]["QuestionAssetPatchRequest"];
    }) => updateQuestionAsset(input.questionId, input.assetId, input.body),
    onSuccess: () => invalidate(),
  });
}

/** 手动补题：`POST /documents/{id}/questions`（201）。 */
export function useCreateManualQuestion(documentId: string) {
  const invalidate = useInvalidateReview(documentId, false);
  return useMutation({
    mutationFn: (body: ManualQuestionCreateRequest) => createManualQuestion(documentId, body),
    onSuccess: () => invalidate(),
  });
}

/**
 * 单题重识别：`POST /questions/{id}/re-extract`（202）。
 * 回执只有 `{questionId, agreement}`——完整结果落在服务端，**必须重新取**而不是把回执合并进
 * 本地（T14 的交接注释：`REEXTRACT_FINISHED` 的本地合并会把 `approved` 题降级）。
 */
export function useReExtractQuestion(documentId: string) {
  const invalidate = useInvalidateReview(documentId, false);
  return useMutation({
    mutationFn: (questionId: string) => reExtractQuestion(questionId),
    onSuccess: () => invalidate(),
  });
}

/** 改分节：`PATCH /documents/{id}/sections/{section_id}`（label/subject/is_question_section）。 */
export function usePatchDocumentSection(documentId: string) {
  const invalidate = useInvalidateReview(documentId, false);
  return useMutation({
    mutationFn: (input: { sectionId: string; body: DocumentSectionPatchRequest }) =>
      patchDocumentSection(documentId, input.sectionId, input.body),
    onSuccess: () => invalidate(),
  });
}

/** 完成审核并入库：`POST /documents/{id}/approve`（409 `review_not_ready` 是预期分支）。 */
export function useApproveDocument(documentId: string) {
  const invalidate = useInvalidateReview(documentId, true);
  return useMutation({
    mutationFn: () => approveDocument(documentId),
    onSuccess: () => invalidate(),
  });
}

/** 删除文档：`POST /documents/{id}/delete`（`with_questions` / `source_only`）。 */
export function useDeleteDocument(documentId: string) {
  const invalidate = useInvalidateReview(documentId, true);
  return useMutation({
    mutationFn: (body: DeleteDocumentRequest) => deleteDocument(documentId, body),
    onSuccess: () => invalidate(),
  });
}
