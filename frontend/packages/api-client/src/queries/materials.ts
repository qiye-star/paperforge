/**
 * 共用材料的写路径（docs/rebuild/10d §三，决策 26）——审核台「设为共用材料 / 改正文 / 移出 / 拆开」：
 *
 *   `createDocumentMaterial()` → POST   /documents/{id}/materials                 {sectionId, content, questionIds} → 201 MaterialOut
 *   `patchDocumentMaterial()`  → PATCH  /documents/{id}/materials/{materialId}    {content?, questionIds?}         → MaterialOut
 *   `deleteDocumentMaterial()` → DELETE /documents/{id}/materials/{materialId}                                      → 204
 *
 * 读路径没有单独的端点：材料随审核组合 `GET /documents/{id}/review` 下发（每节的 `materials`）。所以三个
 * mutation 都失效 `qk.documentReview(documentId)`——调用方先拿回执把本地状态改对，重取让服务端给权威
 * 状态（审核台 MERGE 合并）。
 *
 * 服务端规则（写在这里，调用方不必再猜）：`questionIds` 至少 1 个、必须同一节，PATCH 时是**整体替换**
 * （数组顺序即 `material_order`）；要解散材料用 DELETE，不能把成员改成空。被教师改过的材料来源记为
 * `manual`，重新识别不再覆盖它。
 *
 * 类型一律从生成的 `components["schemas"]` 取（frontend/CLAUDE.md 硬规则），不手抄。
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetch, apiFetchJson, jsonRequest } from "../http";
import { qk } from "./keys";

export type MaterialOut = components["schemas"]["MaterialOut"];
export type MaterialOrigin = components["schemas"]["MaterialOrigin"];
export type MaterialCreateRequest = components["schemas"]["MaterialCreateRequest"];
export type MaterialPatchRequest = components["schemas"]["MaterialPatchRequest"];

function materialsPath(documentId: string): string {
  return `/documents/${encodeURIComponent(documentId)}/materials`;
}

function materialPath(documentId: string, materialId: string): string {
  return `${materialsPath(documentId)}/${encodeURIComponent(materialId)}`;
}

/** 「设为共用材料」：给同一节里选中的几道题建一则材料（来源 manual）。 */
export async function createDocumentMaterial(
  documentId: string,
  body: MaterialCreateRequest,
): Promise<MaterialOut> {
  return apiFetchJson<MaterialOut>(materialsPath(documentId), jsonRequest(body, "POST"));
}

/** 改材料正文 / 成员（成员整体替换，至少 1 个）。 */
export async function patchDocumentMaterial(
  documentId: string,
  materialId: string,
  body: MaterialPatchRequest,
): Promise<MaterialOut> {
  return apiFetchJson<MaterialOut>(materialPath(documentId, materialId), jsonRequest(body, "PATCH"));
}

/** 拆开材料：删掉材料本身，成员题回到普通题（204）。 */
export async function deleteDocumentMaterial(documentId: string, materialId: string): Promise<void> {
  await apiFetch(materialPath(documentId, materialId), { method: "DELETE" });
}

function useInvalidateDocumentReview(documentId: string) {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: qk.documentReview(documentId) });
  };
}

export function useCreateDocumentMaterial(documentId: string) {
  const invalidate = useInvalidateDocumentReview(documentId);
  return useMutation({
    mutationFn: (body: MaterialCreateRequest) => createDocumentMaterial(documentId, body),
    onSuccess: invalidate,
  });
}

export function usePatchDocumentMaterial(documentId: string) {
  const invalidate = useInvalidateDocumentReview(documentId);
  return useMutation({
    mutationFn: (input: { materialId: string; body: MaterialPatchRequest }) =>
      patchDocumentMaterial(documentId, input.materialId, input.body),
    onSuccess: invalidate,
  });
}

export function useDeleteDocumentMaterial(documentId: string) {
  const invalidate = useInvalidateDocumentReview(documentId);
  return useMutation({
    mutationFn: (materialId: string) => deleteDocumentMaterial(documentId, materialId),
    onSuccess: invalidate,
  });
}
