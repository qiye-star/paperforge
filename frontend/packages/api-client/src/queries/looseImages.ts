/**
 * 待绑定图片的写路径（docs/rebuild/10e §三、§8.1，决策 31~33、37）——审核台绑定面板的「绑定 / 改绑 / 忽略 / 撤销」：
 *
 *   `bindLooseImage()`   → POST /documents/{id}/loose-images/{looseImageId}/bind    {questionId}|{questionIds}|{materialId} → LooseImageOut
 *   `rebindLooseImage()` → POST /documents/{id}/loose-images/{looseImageId}/rebind  同上                                  → LooseImageOut
 *   `ignoreLooseImage()` → POST /documents/{id}/loose-images/{looseImageId}/ignore                                        → LooseImageOut
 *   `unbindLooseImage()` → POST /documents/{id}/loose-images/{looseImageId}/unbind                                        → LooseImageOut
 *
 * 读路径没有单独的端点：待绑定图片随审核组合 `GET /documents/{id}/review` 下发（`looseImages`，三种状态都给）。
 * 所以四个 mutation 都失效 `qk.documentReview(documentId)`——绑定在服务端建出的那张图（题图或材料的图）、多题绑定
 * 新建 / 清理的共用材料、漏题检查里的 `pending_image` 诊断与入库门槛都只有重取一次才对得上。调用方先拿回执把本地状态改对。
 *
 * 服务端规则（写在这里，调用方不必再猜）：
 * - `bind` / `rebind` 的请求体 `questionId` / `questionIds` / `materialId` **三选一**（一个都不给 / 给了两个以上 422）；
 *   目标必须属于同一文档（否则 404），`questionIds` 必须同一节。绑到一道题建一张 `role = question` 的题图；`questionIds`
 *   ≥ 2 落成**共用材料的图**（所选题都在同一则材料里就挂到那则材料，否则新建人工材料，成员＝所选题）；`materialId`
 *   绑成那则材料的图（均从页图按框裁剪）。回执里的 `boundMaterialId` 可能是服务端这次新建的材料。
 * - `rebind` 只收 `bound`：同一事务里删掉原来建出的图、清理变空的材料，再按新目标绑定；新目标与原目标相同则原样返回。
 * - 状态不对（`bind`/`ignore` 只收 `pending`，`rebind` 只收 `bound`，`unbind` 只收 `bound`/`ignored`）→ 409
 *   `loose_image_status_conflict`。`unbind` 在 `bound` 时一并删掉绑定建出的那张图（并清理因此变空的材料）。
 *
 * 四个都是 POST 且**不幂等**（第二次会 409 / 重复裁剪），不开自动重试（`http.ts` 只对幂等请求重试）。
 * 类型一律从生成的 `components["schemas"]` 取（frontend/CLAUDE.md 硬规则），不手抄。
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetchJson, jsonRequest } from "../http";
import { qk } from "./keys";

export type LooseImageOut = components["schemas"]["LooseImageOut"];
export type LooseImageCandidateOut = components["schemas"]["LooseImageCandidateOut"];
export type LooseImageStatus = components["schemas"]["LooseImageStatus"];
export type LooseImageReason = components["schemas"]["LooseImageReason"];
export type LooseImageBindRequest = components["schemas"]["LooseImageBindRequest"];

/** 状态不对时的错误码（业务代码只按 `error.code` 分支）。 */
export const LOOSE_IMAGE_STATUS_CONFLICT = "loose_image_status_conflict";

function looseImagePath(documentId: string, looseImageId: string): string {
  return `/documents/${encodeURIComponent(documentId)}/loose-images/${encodeURIComponent(looseImageId)}`;
}

/** 绑到一道题（`{questionId}`）、几道题（`{questionIds}`，≥ 2 落成共用材料的图）或一则共用材料（`{materialId}`），三选一。 */
export async function bindLooseImage(
  documentId: string,
  looseImageId: string,
  body: LooseImageBindRequest,
): Promise<LooseImageOut> {
  return apiFetchJson<LooseImageOut>(`${looseImagePath(documentId, looseImageId)}/bind`, jsonRequest(body, "POST"));
}

/** 改绑一张**已绑定**的图（请求体同 `bind`）：服务端原子地删旧图、清理变空的材料、按新目标绑定。 */
export async function rebindLooseImage(
  documentId: string,
  looseImageId: string,
  body: LooseImageBindRequest,
): Promise<LooseImageOut> {
  return apiFetchJson<LooseImageOut>(`${looseImagePath(documentId, looseImageId)}/rebind`, jsonRequest(body, "POST"));
}

/** 忽略（不是题目内容：广告、装饰图）——`pending → ignored`，不再阻断入库。 */
export async function ignoreLooseImage(documentId: string, looseImageId: string): Promise<LooseImageOut> {
  return apiFetchJson<LooseImageOut>(`${looseImagePath(documentId, looseImageId)}/ignore`, { method: "POST" });
}

/** 撤销：`bound` / `ignored → pending`（`bound` 时删掉绑定建出的那张图）。「解除绑定」与「撤销忽略」都走它。 */
export async function unbindLooseImage(documentId: string, looseImageId: string): Promise<LooseImageOut> {
  return apiFetchJson<LooseImageOut>(`${looseImagePath(documentId, looseImageId)}/unbind`, { method: "POST" });
}

function useInvalidateDocumentReview(documentId: string) {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: qk.documentReview(documentId) });
  };
}

export function useBindLooseImage(documentId: string) {
  const invalidate = useInvalidateDocumentReview(documentId);
  return useMutation({
    mutationFn: (input: { looseImageId: string; body: LooseImageBindRequest }) =>
      bindLooseImage(documentId, input.looseImageId, input.body),
    onSuccess: invalidate,
  });
}

export function useRebindLooseImage(documentId: string) {
  const invalidate = useInvalidateDocumentReview(documentId);
  return useMutation({
    mutationFn: (input: { looseImageId: string; body: LooseImageBindRequest }) =>
      rebindLooseImage(documentId, input.looseImageId, input.body),
    onSuccess: invalidate,
  });
}

export function useIgnoreLooseImage(documentId: string) {
  const invalidate = useInvalidateDocumentReview(documentId);
  return useMutation({
    mutationFn: (looseImageId: string) => ignoreLooseImage(documentId, looseImageId),
    onSuccess: invalidate,
  });
}

export function useUnbindLooseImage(documentId: string) {
  const invalidate = useInvalidateDocumentReview(documentId);
  return useMutation({
    mutationFn: (looseImageId: string) => unbindLooseImage(documentId, looseImageId),
    onSuccess: invalidate,
  });
}
