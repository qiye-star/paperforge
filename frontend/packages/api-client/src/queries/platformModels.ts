/**
 * 运营端模型池查询层（docs/plan/14 Wave B · B3，`/platform/*`，仅平台运营会话可用）：
 *   `usePlatformModelProfiles()`        → GET    /platform/model-profiles
 *   `usePlatformModelPresets()`         → GET    /platform/models/presets
 *   `useDiscoverPlatformModels()`       → POST   /platform/models/discover   表单 Key 或已存 `profileId`
 *   `useCreate/Update/DeletePlatformModelProfile()`
 *   `useSetDefaultPlatformModelProfile()` → PUT  /platform/model-profiles/{id}/default
 *   `useTestPlatformModelProfile()`     → POST   /platform/model-profiles/{id}/test
 *   `useRepricePlatformModelProfile()`  → POST   /platform/model-profiles/{id}/reprice
 *
 * **API Key 绝不进 query key**：拉列表是 `useMutation`（`gcTime: 0`），响应体只有 `apiKeyMask`。
 * 平台 PATCH 沿用教师端的语义：只发改动的字段；四个价格字段显式传 `null` 表示清空。
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetch, apiFetchJson, jsonRequest } from "../http";
import { qk } from "./keys";
import type {
  DiscoverModelsResult,
  ModelPresetList,
  ModelProfile,
  ModelProfileUpdate,
  ModelTestResult,
} from "./models";

type Schemas = components["schemas"];

export type PlatformModelProfileList = Schemas["jianti_api__routers__platform__ModelProfileListOut"];
export type PlatformModelProfileCreate = Schemas["PlatformModelProfileIn"];
export type PlatformDiscoverRequest = Schemas["PlatformDiscoverIn"];
export type RepriceRequest = Schemas["RepriceIn"];
export type RepriceResult = Schemas["RepriceResultOut"];

const profilePath = (id: string) => `/platform/model-profiles/${encodeURIComponent(id)}`;

export async function fetchPlatformModelProfiles(): Promise<PlatformModelProfileList> {
  return apiFetchJson<PlatformModelProfileList>("/platform/model-profiles");
}

export async function fetchPlatformModelPresets(): Promise<ModelPresetList> {
  return apiFetchJson<ModelPresetList>("/platform/models/presets");
}

export async function createPlatformModelProfile(body: PlatformModelProfileCreate): Promise<ModelProfile> {
  return apiFetchJson<ModelProfile>("/platform/model-profiles", jsonRequest(body));
}

export async function updatePlatformModelProfile(id: string, body: ModelProfileUpdate): Promise<ModelProfile> {
  return apiFetchJson<ModelProfile>(profilePath(id), jsonRequest(body, "PATCH"));
}

/** 204 无响应体——用 `apiFetch`。 */
export async function deletePlatformModelProfile(id: string): Promise<void> {
  await apiFetch(profilePath(id), { method: "DELETE" });
}

/** PUT 不带 body；返回被设为默认的那条配置（`isDefault: true`）。 */
export async function setPlatformDefaultModelProfile(id: string): Promise<ModelProfile> {
  return apiFetchJson<ModelProfile>(`${profilePath(id)}/default`, { method: "PUT" });
}

export async function testPlatformModelProfile(id: string): Promise<ModelTestResult> {
  return apiFetchJson<ModelTestResult>(`${profilePath(id)}/test`, { method: "POST" });
}

export async function discoverPlatformModels(body: PlatformDiscoverRequest): Promise<DiscoverModelsResult> {
  return apiFetchJson<DiscoverModelsResult>("/platform/models/discover", jsonRequest(body));
}

/** `apply` 缺省 false = 演练（只算不写）；第二步确认时才传 `apply: true`。 */
export async function repricePlatformModelProfile(id: string, body: RepriceRequest): Promise<RepriceResult> {
  return apiFetchJson<RepriceResult>(`${profilePath(id)}/reprice`, jsonRequest(body));
}

export function usePlatformModelProfiles() {
  return useQuery({ queryKey: qk.platformModelProfiles(), queryFn: fetchPlatformModelProfiles });
}

export function usePlatformModelPresets() {
  return useQuery({ queryKey: qk.platformModelPresets(), queryFn: fetchPlatformModelPresets, staleTime: Infinity });
}

function useProfilesMutation<TVariables, TResult>(mutationFn: (variables: TVariables) => Promise<TResult>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: qk.platformModelProfiles() });
    },
  });
}

export function useCreatePlatformModelProfile() {
  return useProfilesMutation(createPlatformModelProfile);
}

export function useUpdatePlatformModelProfile() {
  return useProfilesMutation(({ id, body }: { id: string; body: ModelProfileUpdate }) =>
    updatePlatformModelProfile(id, body),
  );
}

export function useDeletePlatformModelProfile() {
  return useProfilesMutation(deletePlatformModelProfile);
}

export function useSetDefaultPlatformModelProfile() {
  return useProfilesMutation(setPlatformDefaultModelProfile);
}

/** 测试连接会把结果写回配置（lastTestStatus/…），所以要刷新列表。 */
export function useTestPlatformModelProfile() {
  return useProfilesMutation(testPlatformModelProfile);
}

export function useDiscoverPlatformModels() {
  return useMutation({ mutationFn: discoverPlatformModels, gcTime: 0 });
}

/** 重算不改配置本身，不刷新配置列表。 */
export function useRepricePlatformModelProfile() {
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: RepriceRequest }) => repricePlatformModelProfile(id, body),
  });
}
