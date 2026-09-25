/**
 * 答案卷补充导入（docs/plan/10 §2.6）。三个端点：
 *   `useSubmitAnswerImportBatch`  → POST /documents/{id}/answer-imports/batches
 *   `useAnswerImport`             → GET  /documents/{id}/answer-imports/{importId}（重新拉取/轮询）
 *   `useBindUnknownAnswer`        → POST /documents/{id}/answer-imports/{importId}/bind
 *
 * 权限契约由后端负责（没有 "只对已审核文档可用" 的门槛——见 docs/plan/10 §2.6）。前端按
 * `overwrite` 布尔标志决定是否覆盖已有答案，`unknownNumbers` 交给人工绑定。
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetchJson, jsonRequest } from "../http";
import { documentPath } from "./documents";
import { qk } from "./keys";

export type AnswerImportOut = components["schemas"]["AnswerImportOut"];
export type AnswerImportBatchRequest = components["schemas"]["AnswerImportBatchRequest"];
export type AnswerImportBindRequest = components["schemas"]["AnswerImportBindRequest"];

function answerImportsPath(documentId: string): string {
  return `${documentPath(documentId)}/answer-imports`;
}

export async function submitAnswerImportBatch(
  documentId: string,
  body: AnswerImportBatchRequest,
): Promise<AnswerImportOut> {
  return apiFetchJson<AnswerImportOut>(`${answerImportsPath(documentId)}/batches`, jsonRequest(body));
}

export async function fetchAnswerImport(
  documentId: string,
  importId: string,
): Promise<AnswerImportOut> {
  return apiFetchJson<AnswerImportOut>(
    `${answerImportsPath(documentId)}/${encodeURIComponent(importId)}`,
  );
}

export async function bindUnknownAnswer(
  documentId: string,
  importId: string,
  body: AnswerImportBindRequest,
): Promise<AnswerImportOut> {
  return apiFetchJson<AnswerImportOut>(
    `${answerImportsPath(documentId)}/${encodeURIComponent(importId)}/bind`,
    jsonRequest(body),
  );
}

export function useAnswerImport(
  documentId: string | null | undefined,
  importId: string | null | undefined,
) {
  return useQuery({
    queryKey: qk.answerImport(documentId ?? "", importId ?? ""),
    queryFn: () => fetchAnswerImport(documentId as string, importId as string),
    enabled: Boolean(documentId && importId),
  });
}

export function useSubmitAnswerImportBatch(documentId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: AnswerImportBatchRequest) => submitAnswerImportBatch(documentId, body),
    onSuccess: (result) => {
      queryClient.setQueryData(qk.answerImport(documentId, result.importId), result);
      void queryClient.invalidateQueries({ queryKey: qk.document(documentId) });
    },
  });
}

export function useBindUnknownAnswer(documentId: string, importId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: AnswerImportBindRequest) => bindUnknownAnswer(documentId, importId, body),
    onSuccess: (result) => {
      queryClient.setQueryData(qk.answerImport(documentId, importId), result);
    },
  });
}
