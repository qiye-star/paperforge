/**
 * 标签目录查询层（docs/plan/14 Wave D · D2，docs/rebuild/14 §4.2）。同一套形状、两组端点：
 *   运营   `/platform/tag-catalog`：平台级公共标签树（按 学科 × 学段），增改停用删除；
 *   校管   `/school/tag-catalog`：合并视图（平台标签只读 `readOnly=true, scope="platform"` + 本校扩充可编辑）。
 *
 *   `useTagCatalog(scope, {subject, stage})`   → GET    {base}
 *   `useCreateTag(scope)`                      → POST   {base}
 *   `useUpdateTag(scope)`                      → PATCH  {base}/{id}   name / parentId / sortOrder / retired
 *   `useDeleteTag(scope)`                      → DELETE {base}/{id}   （204；被题目使用时 409 `tag_in_use`）
 *
 * 任何写操作成功后该 scope 的整个 `["tag-catalog", scope]` 前缀失效。
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetch, apiFetchJson, jsonRequest } from "../http";
import { qk } from "./keys";

type Schemas = components["schemas"];

export type TagCatalogScope = "platform" | "school";
export type TagCatalogItem = Schemas["TagCatalogItemOut"];
export type TagCatalogList = Schemas["TagCatalogListOut"];
export type TagCatalogCreate = Schemas["TagCatalogCreateIn"];
export type TagCatalogPatch = Schemas["TagCatalogPatchIn"];
export interface TagCatalogQuery {
  subject?: string;
  stage?: "primary" | "middle" | "high";
}

export function tagCatalogBase(scope: TagCatalogScope): string {
  return scope === "platform" ? "/platform/tag-catalog" : "/school/tag-catalog";
}

export async function fetchTagCatalog(scope: TagCatalogScope, query: TagCatalogQuery = {}): Promise<TagCatalogList> {
  const params = new URLSearchParams();
  if (query.subject) params.set("subject", query.subject);
  if (query.stage) params.set("stage", query.stage);
  const search = params.toString();
  return apiFetchJson<TagCatalogList>(search ? `${tagCatalogBase(scope)}?${search}` : tagCatalogBase(scope));
}

export async function createTag(scope: TagCatalogScope, body: TagCatalogCreate): Promise<TagCatalogItem> {
  return apiFetchJson<TagCatalogItem>(tagCatalogBase(scope), jsonRequest(body));
}

export async function updateTag(scope: TagCatalogScope, id: string, body: TagCatalogPatch): Promise<TagCatalogItem> {
  return apiFetchJson<TagCatalogItem>(`${tagCatalogBase(scope)}/${encodeURIComponent(id)}`, jsonRequest(body, "PATCH"));
}

export async function deleteTag(scope: TagCatalogScope, id: string): Promise<void> {
  await apiFetch(`${tagCatalogBase(scope)}/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function useTagCatalog(scope: TagCatalogScope, query: TagCatalogQuery, enabled = true) {
  return useQuery({
    queryKey: qk.tagCatalog(scope, { ...query }),
    queryFn: () => fetchTagCatalog(scope, query),
    enabled,
  });
}

function useCatalogMutation<TVariables, TResult>(
  scope: TagCatalogScope,
  mutationFn: (variables: TVariables) => Promise<TResult>,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: qk.tagCatalogAll(scope) }),
  });
}

export function useCreateTag(scope: TagCatalogScope) {
  return useCatalogMutation(scope, (body: TagCatalogCreate) => createTag(scope, body));
}

export function useUpdateTag(scope: TagCatalogScope) {
  return useCatalogMutation(scope, ({ id, body }: { id: string; body: TagCatalogPatch }) => updateTag(scope, id, body));
}

export function useDeleteTag(scope: TagCatalogScope) {
  return useCatalogMutation(scope, (id: string) => deleteTag(scope, id));
}
