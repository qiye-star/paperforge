/**
 * 我的模板（docs/rebuild/12 Task 9，D4/R22）——教师自建的组卷模板；四个内置预设是前端冻结数据
 * （`@jianti/domain` 的 `PAPER_PRESETS`），从不经过这几个端点。
 *
 *   `fetchPaperTemplates(subject, stage)`/`usePaperTemplates(subject, stage)`
 *                                     → GET    /paper-templates?subject=&stage=   按当前试卷学科/学段过滤，按更新时间降序
 *   `createPaperTemplate(body)`       → POST   /paper-templates                    重名 409 `duplicate_name`
 *   `replacePaperTemplate(id, body)`  → PUT    /paper-templates/{id}               整体覆盖
 *   `deletePaperTemplate(id)`         → DELETE /paper-templates/{id}               204
 *
 * 三个写 mutation 都失效字面量前缀 `["paper-templates"]`（`qk.paperTemplates(subject, stage)`
 * 的第一段）——重名覆盖、切换学科/学段之类的场景不值得为了精确失效而各自传参数，直接重取。
 *
 * 类型一律从生成的 `components["schemas"]` 取（frontend/CLAUDE.md 硬规则），不手抄。
 */
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetch, apiFetchJson, jsonRequest } from "../http";
import { qk } from "./keys";

export type PaperTemplate = components["schemas"]["PaperTemplateOut"];
export type PaperTemplateRequest = components["schemas"]["PaperTemplateIn"];

function paperTemplatePath(templateId: string): string {
  return `/paper-templates/${encodeURIComponent(templateId)}`;
}

function paperTemplatesQueryString(subject: string, stage: string): string {
  const params = new URLSearchParams({ subject, stage });
  return `?${params.toString()}`;
}

export async function fetchPaperTemplates(subject: string, stage: string): Promise<PaperTemplate[]> {
  return apiFetchJson<PaperTemplate[]>(`/paper-templates${paperTemplatesQueryString(subject, stage)}`);
}

/** 重名 409 `duplicate_name`——界面据此问「覆盖同名模板？」再改走 `replacePaperTemplate`。 */
export async function createPaperTemplate(body: PaperTemplateRequest): Promise<PaperTemplate> {
  return apiFetchJson<PaperTemplate>("/paper-templates", jsonRequest(body, "POST"));
}

export async function replacePaperTemplate(
  templateId: string,
  body: PaperTemplateRequest,
): Promise<PaperTemplate> {
  return apiFetchJson<PaperTemplate>(paperTemplatePath(templateId), jsonRequest(body, "PUT"));
}

export async function deletePaperTemplate(templateId: string): Promise<void> {
  await apiFetch(paperTemplatePath(templateId), { method: "DELETE" });
}

export function usePaperTemplates(subject: string, stage: string) {
  return useQuery({
    queryKey: qk.paperTemplates(subject, stage),
    queryFn: () => fetchPaperTemplates(subject, stage),
  });
}

/** 三个写 mutation 共用的失效目标：字面量前缀 `["paper-templates"]`。导出成纯函数便于独立单测。 */
export function invalidatePaperTemplates(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: ["paper-templates"] });
}

export function useCreatePaperTemplate() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: PaperTemplateRequest) => createPaperTemplate(body),
    onSuccess: () => invalidatePaperTemplates(queryClient),
  });
}

export function useReplacePaperTemplate() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { templateId: string; body: PaperTemplateRequest }) =>
      replacePaperTemplate(input.templateId, input.body),
    onSuccess: () => invalidatePaperTemplates(queryClient),
  });
}

export function useDeletePaperTemplate() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (templateId: string) => deletePaperTemplate(templateId),
    onSuccess: () => invalidatePaperTemplates(queryClient),
  });
}
