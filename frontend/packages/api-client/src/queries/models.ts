/**
 * 模型配置查询层（docs/rebuild/10c）——`/models` 的全部端点：
 *   `useModelProfiles()`        → GET    /models                 配置列表（上传工作台的 `ModelSelectPanel` 也用）
 *   `useModelPresets()`         → GET    /models/presets         服务商模板（随代码发布，永不过期）
 *   `useDiscoverModels()`       → POST   /models/discover        用**表单里的 Key** 拉模型列表
 *   `useDiscoverStoredModels()` → POST   /models/{id}/discover   用**已保存的 Key** 拉模型列表
 *   `useCreate/Update/DeleteModelProfile()`、`useSetDefaultModelProfile()`、`useTestModelProfile()`
 *
 * **API Key 绝不进 query key**：拉列表是 `useMutation`（`gcTime: 0`，结果不在缓存里多留），
 * 不是 `useQuery`——后者会把 Key 当作缓存键常驻内存。
 *
 * 响应体 `jianti_api__routers__models__ModelProfileListOut`（`{items, defaultProfileId}`）与
 * `/platform/*` 那个同名不同结构的类型不是一回事——这里用带模块前缀的那个名字。
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetch, apiFetchJson, jsonRequest } from "../http";
import { qk } from "./keys";

type Schemas = components["schemas"];

export type ModelProfile = Schemas["ModelProfileOut"];
export type ModelProfileList = Schemas["jianti_api__routers__models__ModelProfileListOut"];
export type ModelProfileCreate = Schemas["ModelProfileIn"];
export type ModelProfileUpdate = Schemas["ModelProfileUpdateIn"];
export type ModelPreset = Schemas["ModelPresetOut"];
export type ModelPresetList = Schemas["ModelPresetListOut"];
export type DiscoverModelsRequest = Schemas["DiscoverModelsRequest"];
export type DiscoverModelsResult = Schemas["DiscoverModelsOut"];
export type DiscoveredModel = Schemas["DiscoveredModelOut"];
export type ModelTestResult = Schemas["ModelTestResultOut"];
export type ModelProtocol = ModelProfile["provider"];

const profilePath = (id: string) => `/models/${encodeURIComponent(id)}`;

export async function fetchModelProfiles(): Promise<ModelProfileList> {
  return apiFetchJson<ModelProfileList>("/models");
}

export async function fetchModelPresets(): Promise<ModelPresetList> {
  return apiFetchJson<ModelPresetList>("/models/presets");
}

export async function createModelProfile(body: ModelProfileCreate): Promise<ModelProfile> {
  return apiFetchJson<ModelProfile>("/models", jsonRequest(body));
}

export async function updateModelProfile(id: string, body: ModelProfileUpdate): Promise<ModelProfile> {
  return apiFetchJson<ModelProfile>(profilePath(id), jsonRequest(body, "PATCH"));
}

/** 204 无响应体——用 `apiFetch`（`apiFetchJson` 遇到空 body 会抛）。 */
export async function deleteModelProfile(id: string): Promise<void> {
  await apiFetch(profilePath(id), { method: "DELETE" });
}

export async function setDefaultModelProfile(profileId: string | null): Promise<string | null> {
  const result = await apiFetchJson<Schemas["DefaultModelProfileOut"]>(
    "/models/default",
    jsonRequest({ profileId } satisfies Schemas["SetDefaultModelProfileRequest"], "PUT"),
  );
  return result.profileId ?? null;
}

export async function testModelProfile(id: string): Promise<ModelTestResult> {
  return apiFetchJson<ModelTestResult>(`${profilePath(id)}/test`, { method: "POST" });
}

export async function discoverModels(body: DiscoverModelsRequest): Promise<DiscoverModelsResult> {
  return apiFetchJson<DiscoverModelsResult>("/models/discover", jsonRequest(body));
}

export async function discoverStoredModels(profileId: string): Promise<DiscoverModelsResult> {
  return apiFetchJson<DiscoverModelsResult>(`${profilePath(profileId)}/discover`, { method: "POST" });
}

export function useModelProfiles() {
  return useQuery({ queryKey: qk.modelProfiles(), queryFn: fetchModelProfiles });
}

export function useModelPresets() {
  return useQuery({ queryKey: qk.modelPresets(), queryFn: fetchModelPresets, staleTime: Infinity });
}

function useProfilesMutation<TVariables, TResult>(
  mutationFn: (variables: TVariables) => Promise<TResult>,
  { alsoUsage = false }: { alsoUsage?: boolean } = {},
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: qk.modelProfiles() });
      // 改名/删除会改变用量页的显示名与「已删除」桶；测试连接本身会写一条用量。
      if (alsoUsage) void queryClient.invalidateQueries({ queryKey: qk.usage() });
    },
  });
}

export function useCreateModelProfile() {
  return useProfilesMutation(createModelProfile);
}

export function useUpdateModelProfile() {
  return useProfilesMutation(
    ({ id, body }: { id: string; body: ModelProfileUpdate }) => updateModelProfile(id, body),
    { alsoUsage: true },
  );
}

export function useDeleteModelProfile() {
  return useProfilesMutation(deleteModelProfile, { alsoUsage: true });
}

export function useSetDefaultModelProfile() {
  return useProfilesMutation(setDefaultModelProfile);
}

export function useTestModelProfile() {
  return useProfilesMutation(testModelProfile, { alsoUsage: true });
}

export function useDiscoverModels() {
  return useMutation({ mutationFn: discoverModels, gcTime: 0 });
}

export function useDiscoverStoredModels() {
  return useMutation({ mutationFn: discoverStoredModels, gcTime: 0 });
}
