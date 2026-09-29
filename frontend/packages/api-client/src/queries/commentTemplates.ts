/**
 * 评语模板（13 追加需求）——教师批改时一键插入的常用评语，分逐题评语（`question`）与总评（`submission`）两类。
 *
 *   `fetchCommentTemplates(kind)`/`useCommentTemplates(kind)`
 *                                        → GET    /comment-templates?kind=   先本人的，后内置预设（`builtin: true`、`id: null`）
 *   `createCommentTemplate(body)`        → POST   /comment-templates         同文字 409 `duplicate_name`，超过 50 条 422 `validation_failed`
 *   `updateCommentTemplate(id, body)`    → PATCH  /comment-templates/{id}    改文字，重名 409
 *   `deleteCommentTemplate(id)`          → DELETE /comment-templates/{id}    204
 *
 * 失效：新建按请求体的 `kind`、修改按回执的 `kind` 失效 `qk.commentTemplates(kind)`；删除的回执没有正文、
 * 调用方也未必知道类别，失效两类共用的前缀 `qk.commentTemplates()`。只有教师能用，别人的模板一律 404。
 *
 * 类型一律从生成的 `components["schemas"]` 取（frontend/CLAUDE.md 硬规则），不手抄。
 */
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetch, apiFetchJson, jsonRequest } from "../http";
import { qk } from "./keys";

export type CommentTemplate = components["schemas"]["CommentTemplateOut"];
export type CommentTemplateKind = components["schemas"]["CommentTemplateKind"];
export type CommentTemplateList = components["schemas"]["CommentTemplateListOut"];
export type CommentTemplateCreateRequest = components["schemas"]["CommentTemplateCreateIn"];
export type CommentTemplateUpdateRequest = components["schemas"]["CommentTemplateUpdateIn"];

function commentTemplatePath(templateId: string): string {
  return `/comment-templates/${encodeURIComponent(templateId)}`;
}

export async function fetchCommentTemplates(kind: CommentTemplateKind): Promise<CommentTemplate[]> {
  const params = new URLSearchParams({ kind });
  const list = await apiFetchJson<CommentTemplateList>(`/comment-templates?${params.toString()}`);
  return list.items;
}

export async function createCommentTemplate(body: CommentTemplateCreateRequest): Promise<CommentTemplate> {
  return apiFetchJson<CommentTemplate>("/comment-templates", jsonRequest(body, "POST"));
}

export async function updateCommentTemplate(
  templateId: string,
  body: CommentTemplateUpdateRequest,
): Promise<CommentTemplate> {
  return apiFetchJson<CommentTemplate>(commentTemplatePath(templateId), jsonRequest(body, "PATCH"));
}

export async function deleteCommentTemplate(templateId: string): Promise<void> {
  await apiFetch(commentTemplatePath(templateId), { method: "DELETE" });
}

export function useCommentTemplates(kind: CommentTemplateKind) {
  return useQuery({
    queryKey: qk.commentTemplates(kind),
    queryFn: () => fetchCommentTemplates(kind),
  });
}

/** 写 mutation 的失效目标：给 `kind` 只失效该类，不给失效两类共用前缀。导出成纯函数便于独立单测。 */
export function invalidateCommentTemplates(queryClient: QueryClient, kind?: CommentTemplateKind): void {
  void queryClient.invalidateQueries({ queryKey: qk.commentTemplates(kind) });
}

export function useCreateCommentTemplate() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CommentTemplateCreateRequest) => createCommentTemplate(body),
    onSuccess: (_created, body) => invalidateCommentTemplates(queryClient, body.kind),
  });
}

export function useUpdateCommentTemplate() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { templateId: string; text: string }) =>
      updateCommentTemplate(input.templateId, { text: input.text }),
    onSuccess: (updated) => invalidateCommentTemplates(queryClient, updated.kind),
  });
}

export function useDeleteCommentTemplate() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (templateId: string) => deleteCommentTemplate(templateId),
    onSuccess: () => invalidateCommentTemplates(queryClient),
  });
}
