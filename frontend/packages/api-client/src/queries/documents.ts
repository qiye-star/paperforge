/**
 * `/documents` 的查询与变更钩子（docs/plan/10 §2.2 的查询模块清单，上传工作台用）。
 *
 * 每个 `use*` 都是对同文件里一个**纯异步函数**的薄包装——请求路径、参数拼装、失效哪个
 * `qk` 都落在那些函数各自的 `onSuccess` 里。这样测试可以脱离 React Query 与 DOM，直接对着
 * mock 的 `fetch` 断言请求形状（照 `http.test.ts` 的写法，`frontend/` 没有 jsdom）。
 *
 * 类型一律从生成的 `components["schemas"]` 取，不手抄（frontend/CLAUDE.md 硬规则）。
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetchJson, jsonRequest } from "../http";
import { qk } from "./keys";

export type DocumentOut = components["schemas"]["DocumentOut"];
export type DocumentListItem = components["schemas"]["DocumentListItemOut"];
export type DocumentListPage = components["schemas"]["Page_DocumentListItemOut_"];
export type DocumentListStatus = components["schemas"]["DocumentStatus"];
export type DocumentCreateRequest = components["schemas"]["DocumentCreateRequest"];
export type DocumentCreateResult = components["schemas"]["DocumentCreateResult"];
export type ConfirmOriginalUploadRequest = components["schemas"]["ConfirmOriginalUploadRequest"];
export type ConfirmOriginalUploadResult = components["schemas"]["ConfirmOriginalUploadResult"];
export type QueueDocumentRequest = components["schemas"]["QueueDocumentRequest"];
export type QueueDocumentResult = components["schemas"]["QueueDocumentResult"];

/** `GET /documents` 的过滤/分页参数，与生成契约的 query 字段一一对应。 */
export interface DocumentListParams {
  page?: number;
  pageSize?: number;
  sort?: string | null;
  status?: DocumentListStatus | null;
  subject?: string | null;
  grade?: string | null;
}

function documentListPath(params: DocumentListParams = {}): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    // `undefined`/`null` 表示"不过滤"，不要序列化成 `status=null` 这种字符串。
    if (value === undefined || value === null || value === "") continue;
    query.set(key, String(value));
  }
  const suffix = query.toString();
  return suffix ? `/documents?${suffix}` : "/documents";
}

export function documentPath(documentId: string): string {
  return `/documents/${encodeURIComponent(documentId)}`;
}

export async function createDocument(body: DocumentCreateRequest): Promise<DocumentCreateResult> {
  return apiFetchJson<DocumentCreateResult>("/documents", jsonRequest(body));
}

export async function fetchDocument(documentId: string): Promise<DocumentOut> {
  return apiFetchJson<DocumentOut>(documentPath(documentId));
}

export async function fetchDocumentList(params: DocumentListParams = {}): Promise<DocumentListPage> {
  return apiFetchJson<DocumentListPage>(documentListPath(params));
}

export async function confirmUpload(
  documentId: string,
  body: ConfirmOriginalUploadRequest,
): Promise<ConfirmOriginalUploadResult> {
  return apiFetchJson<ConfirmOriginalUploadResult>(
    `${documentPath(documentId)}/confirm-upload`,
    jsonRequest(body),
  );
}

/**
 * 入队识题。缺省请求体 `{ allowDuplicateContent: false }`：第一次入队时后端按逐页文字查内容相同的
 * 文档，命中即 409 `duplicate_document_content`（docs/rebuild/10f §3.2）；只有教师点了「仍然识别」
 * 才传 `true`。
 */
export async function queueDocumentExtraction(
  documentId: string,
  body: QueueDocumentRequest = { allowDuplicateContent: false },
): Promise<QueueDocumentResult> {
  return apiFetchJson<QueueDocumentResult>(`${documentPath(documentId)}/queue`, jsonRequest(body));
}

/**
 * 新建文档。去重命中（`dedup: true`）时后端不建新行——列表仍然要失效以反映最新状态。
 * `allowDuplicateName: false` 时同名（非 `failed`）文档会 409 `duplicate_document_name`、不建行
 * （docs/rebuild/10f §2.2）。
 */
export function useCreateDocument() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: createDocument,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: qk.documents() });
    },
  });
}

export function useConfirmUpload() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (variables: { documentId: string; body: ConfirmOriginalUploadRequest }) =>
      confirmUpload(variables.documentId, variables.body),
    onSuccess: (_result, variables) => {
      void queryClient.invalidateQueries({ queryKey: qk.document(variables.documentId) });
      void queryClient.invalidateQueries({ queryKey: qk.documents() });
    },
  });
}

export function useQueueDocumentExtraction() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (variables: { documentId: string; body?: QueueDocumentRequest }) =>
      queueDocumentExtraction(variables.documentId, variables.body),
    onSuccess: (_result, variables) => {
      void queryClient.invalidateQueries({ queryKey: qk.document(variables.documentId) });
      void queryClient.invalidateQueries({ queryKey: qk.documents() });
      void queryClient.invalidateQueries({ queryKey: qk.queue() });
    },
  });
}

export function useDocument(documentId: string | null | undefined) {
  return useQuery({
    queryKey: qk.document(documentId ?? ""),
    queryFn: () => fetchDocument(documentId as string),
    enabled: Boolean(documentId),
  });
}

/**
 * `GET /documents` 列表（上传工作台的 `QueueView` 靠它恢复刷新后仍在处理的文档）。
 * key 用 `[...qk.documents(), "list", params]`——`invalidateQueries({ queryKey: qk.documents() })`
 * 按前缀匹配会一并失效它，而不同参数各占一份缓存。
 */
export function useDocumentList(params: DocumentListParams = {}) {
  return useQuery({
    queryKey: [...qk.documents(), "list", params] as const,
    queryFn: () => fetchDocumentList(params),
  });
}
