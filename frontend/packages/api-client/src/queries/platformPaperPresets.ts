/**
 * 运营端组卷预设版本管理（docs/plan/14 Wave D · D3/D5，docs/rebuild/14 §4.3；仅运营会话）：
 *   `usePlatformPaperPresets()`            → GET   /platform/paper-presets                              全部版本（含草稿）
 *   `useCreatePresetVersion()`             → POST  /platform/paper-presets/{key}/versions                新建草稿版本
 *   `useUpdatePresetDraft()`               → PATCH /platform/paper-presets/{key}/versions/{version}      修改草稿
 *   `usePublishPresetVersion()`            → POST  …/{version}/publish                                   发布（只影响新建试卷）
 *   `useRetirePresetVersion()`             → POST  …/{version}/retire                                    停用（不能停用唯一已发布版本）
 *
 * 教师端读取的 `GET /paper-presets`（`usePaperPresets`，见 `paperPresets.ts`）不重复；写操作成功后同时失效它。
 */
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetchJson, jsonRequest } from "../http";
import { qk } from "./keys";

type Schemas = components["schemas"];

export type PlatformPresetVersion = Schemas["PlatformPresetVersionOut"];
export type PresetDefinition = Schemas["PaperPresetDefinition"];
export type PresetSectionDefinition = Schemas["PresetSectionDefinition"];
export type PresetVersionStatus = Schemas["PaperPresetVersionStatus"];
export type PresetVersionCreate = Schemas["PresetVersionCreateIn"];
export type PresetVersionPatch = Schemas["PresetVersionPatchIn"];

function versionPath(key: string, version: number): string {
  return `/platform/paper-presets/${encodeURIComponent(key)}/versions/${version}`;
}

export async function fetchPlatformPaperPresets(): Promise<PlatformPresetVersion[]> {
  return apiFetchJson<PlatformPresetVersion[]>("/platform/paper-presets");
}

export async function createPresetVersion(key: string, body: PresetVersionCreate): Promise<PlatformPresetVersion> {
  return apiFetchJson<PlatformPresetVersion>(
    `/platform/paper-presets/${encodeURIComponent(key)}/versions`,
    jsonRequest(body),
  );
}

export async function updatePresetDraft(
  key: string,
  version: number,
  body: PresetVersionPatch,
): Promise<PlatformPresetVersion> {
  return apiFetchJson<PlatformPresetVersion>(versionPath(key, version), jsonRequest(body, "PATCH"));
}

export async function publishPresetVersion(key: string, version: number): Promise<PlatformPresetVersion> {
  return apiFetchJson<PlatformPresetVersion>(`${versionPath(key, version)}/publish`, { method: "POST" });
}

export async function retirePresetVersion(key: string, version: number): Promise<PlatformPresetVersion> {
  return apiFetchJson<PlatformPresetVersion>(`${versionPath(key, version)}/retire`, { method: "POST" });
}

export function usePlatformPaperPresets() {
  return useQuery({ queryKey: qk.platformPaperPresets(), queryFn: fetchPlatformPaperPresets });
}

function invalidate(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: qk.platformPaperPresets() });
  void queryClient.invalidateQueries({ queryKey: qk.paperPresets() });
}

function usePresetMutation<TVariables>(mutationFn: (variables: TVariables) => Promise<PlatformPresetVersion>) {
  const queryClient = useQueryClient();
  return useMutation({ mutationFn, onSuccess: () => invalidate(queryClient) });
}

export function useCreatePresetVersion() {
  return usePresetMutation(({ key, body }: { key: string; body: PresetVersionCreate }) => createPresetVersion(key, body));
}

export function useUpdatePresetDraft() {
  return usePresetMutation(({ key, version, body }: { key: string; version: number; body: PresetVersionPatch }) =>
    updatePresetDraft(key, version, body),
  );
}

export function usePublishPresetVersion() {
  return usePresetMutation(({ key, version }: { key: string; version: number }) => publishPresetVersion(key, version));
}

export function useRetirePresetVersion() {
  return usePresetMutation(({ key, version }: { key: string; version: number }) => retirePresetVersion(key, version));
}
