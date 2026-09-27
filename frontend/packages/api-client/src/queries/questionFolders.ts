/**
 * 题库文件夹的写路径（docs/rebuild/11 §4.1）——文件夹树本身随 `GET /bank/overview` 下发
 * （`BankOverviewOut.folders`，直属卡片数），这里只有三个写端点：
 *
 *   `createQuestionFolder()` → POST   /question-folders             {name, parentId?}   → 201 QuestionFolderOut
 *   `updateQuestionFolder()` → PATCH  /question-folders/{folderId}  {name?, parentId?}  → QuestionFolderOut
 *   `deleteQuestionFolder()` → DELETE /question-folders/{folderId}                        → 204（须为空）
 *
 * **`parentId` 缺省 = 不动，显式 `null` = 移到根**：服务端靠 `model_fields_set` 区分「请求体里
 * 有没有这个键」，不是看它的值（两种情况值都是 `None`）。调用方传对象字面量时必须让这两种意图
 * 分别落在「不传这个键」与「传 `parentId: null`」上——`jsonRequest` 用 `JSON.stringify`，
 * 键值为 `undefined` 的属性天然被丢弃，键值为 `null` 的属性原样序列化，这一条不需要额外处理，
 * 但调用方（业务代码）不能自己把「不改」写成 `parentId: undefined` 又手工补全成别的值。
 *
 * 三个 mutation 都失效 `["bank"]`（`bank.ts` 的 `invalidateBank`）——题库页重取才拿得到权威的
 * 文件夹树与各卡片计数，本模块不做乐观缓存修补。
 *
 * 类型一律从生成的 `components["schemas"]` 取（frontend/CLAUDE.md 硬规则），不手抄。
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetch, apiFetchJson, jsonRequest } from "../http";
import { invalidateBank } from "./bank";

export type QuestionFolder = components["schemas"]["QuestionFolderOut"];
export type QuestionFolderCreateRequest = components["schemas"]["QuestionFolderCreateRequest"];
export type QuestionFolderUpdateRequest = components["schemas"]["QuestionFolderUpdateRequest"];

function questionFolderPath(folderId: string): string {
  return `/question-folders/${encodeURIComponent(folderId)}`;
}

/** 新建题库文件夹。 */
export async function createQuestionFolder(body: QuestionFolderCreateRequest): Promise<QuestionFolder> {
  return apiFetchJson<QuestionFolder>("/question-folders", jsonRequest(body, "POST"));
}

/** 改名 / 移动（`parentId` 显式 `null` = 移到根；缺省 = 不动，见上）。 */
export async function updateQuestionFolder(
  folderId: string,
  body: QuestionFolderUpdateRequest,
): Promise<QuestionFolder> {
  return apiFetchJson<QuestionFolder>(questionFolderPath(folderId), jsonRequest(body, "PATCH"));
}

/** 删除（须为空：无子文件夹、无任何状态的题），204。 */
export async function deleteQuestionFolder(folderId: string): Promise<void> {
  await apiFetch(questionFolderPath(folderId), { method: "DELETE" });
}

export function useCreateQuestionFolder() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: QuestionFolderCreateRequest) => createQuestionFolder(body),
    onSuccess: () => invalidateBank(queryClient),
  });
}

export function useUpdateQuestionFolder() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { folderId: string; body: QuestionFolderUpdateRequest }) =>
      updateQuestionFolder(input.folderId, input.body),
    onSuccess: () => invalidateBank(queryClient),
  });
}

export function useDeleteQuestionFolder() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (folderId: string) => deleteQuestionFolder(folderId),
    onSuccess: () => invalidateBank(queryClient),
  });
}
