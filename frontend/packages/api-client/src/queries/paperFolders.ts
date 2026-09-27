/**
 * 卷库文件夹的写路径（docs/rebuild/12 Task 9，R11/R15）——文件夹树本身随 `GET /paper-library`
 * 下发（`PaperLibraryOut.folders`，直属试卷数），这里只有三个写端点：
 *
 *   `createPaperFolder()` → POST   /paper-folders             {name, parentId?}   → 201 PaperFolderOut
 *   `updatePaperFolder()` → PATCH  /paper-folders/{folderId}  {name?, parentId?}  → PaperFolderOut
 *   `deletePaperFolder()` → DELETE /paper-folders/{folderId}                        → 204（须为空）
 *
 * 与 `questionFolders.ts` 同一套规则：`parentId` 缺省 = 不动，显式 `null` = 移到根（服务端靠
 * `model_fields_set` 区分，调用方不能把「不改」写成 `parentId: undefined` 又手工补全）。
 *
 * 三个 mutation 都失效 `qk.paperLibrary()`——卷库页重取才拿得到权威的文件夹树与试卷数。
 *
 * 类型一律从生成的 `components["schemas"]` 取（frontend/CLAUDE.md 硬规则），不手抄。
 */
import { useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetch, apiFetchJson, jsonRequest } from "../http";
import { qk } from "./keys";

export type PaperFolder = components["schemas"]["PaperFolderOut"];
export type PaperFolderCreateRequest = components["schemas"]["PaperFolderCreateIn"];
export type PaperFolderUpdateRequest = components["schemas"]["PaperFolderUpdateIn"];

function paperFolderPath(folderId: string): string {
  return `/paper-folders/${encodeURIComponent(folderId)}`;
}

/** 新建卷库文件夹。 */
export async function createPaperFolder(body: PaperFolderCreateRequest): Promise<PaperFolder> {
  return apiFetchJson<PaperFolder>("/paper-folders", jsonRequest(body, "POST"));
}

/** 改名 / 移动（`parentId` 显式 `null` = 移到根；缺省 = 不动，见上）。 */
export async function updatePaperFolder(
  folderId: string,
  body: PaperFolderUpdateRequest,
): Promise<PaperFolder> {
  return apiFetchJson<PaperFolder>(paperFolderPath(folderId), jsonRequest(body, "PATCH"));
}

/** 删除（须为空：无子文件夹、无试卷），204。 */
export async function deletePaperFolder(folderId: string): Promise<void> {
  await apiFetch(paperFolderPath(folderId), { method: "DELETE" });
}

/** 三个 mutation 共用的失效目标：`qk.paperLibrary()`。导出成纯函数便于独立单测。 */
export function invalidatePaperLibrary(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: qk.paperLibrary() });
}

export function useCreatePaperFolder() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: PaperFolderCreateRequest) => createPaperFolder(body),
    onSuccess: () => invalidatePaperLibrary(queryClient),
  });
}

export function useUpdatePaperFolder() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { folderId: string; body: PaperFolderUpdateRequest }) =>
      updatePaperFolder(input.folderId, input.body),
    onSuccess: () => invalidatePaperLibrary(queryClient),
  });
}

export function useDeletePaperFolder() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (folderId: string) => deletePaperFolder(folderId),
    onSuccess: () => invalidatePaperLibrary(queryClient),
  });
}
