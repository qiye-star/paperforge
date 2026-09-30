/**
 * 平台运营的全平台用户管理查询层（docs/rebuild/14，计划 Wave B / FB1）：
 *
 *   `fetchPlatformUsers(query)`/`usePlatformUsers(query)` → GET  /platform/users                  分页 + q/tenantId/pool/status
 *   `disablePlatformUser(id)` / `enablePlatformUser(id)`   → POST /platform/users/{id}/{disable|enable}
 *
 * 停用/启用的响应带 `casdoorSynced`：为 false 表示本库已改、Casdoor 侧 `isForbidden` 同步失败（尽力而为，见计划 R2）。
 * 写操作失效字面量前缀 `["platform","users"]`。
 */
import { keepPreviousData, useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";

import type { components, operations } from "../generated/schema";
import { apiFetchJson } from "../http";
import { qk } from "./keys";
import { platformQueryString } from "./platformTenants";

type Schemas = components["schemas"];

export type PlatformUser = Schemas["PlatformUserOut"];
export type PlatformUserPage = Schemas["Page_PlatformUserOut_"];
export type PlatformUserMembership = Schemas["PlatformUserMembershipOut"];
export type PlatformUserStatusResult = Schemas["PlatformUserStatusOut"];
export type PlatformUsersQuery = NonNullable<operations["listPlatformUsers"]["parameters"]["query"]>;

export async function fetchPlatformUsers(query: PlatformUsersQuery = {}): Promise<PlatformUserPage> {
  const search = platformQueryString(query);
  return apiFetchJson<PlatformUserPage>(search ? `/platform/users?${search}` : "/platform/users");
}

export async function disablePlatformUser(userId: string): Promise<PlatformUserStatusResult> {
  return apiFetchJson<PlatformUserStatusResult>(`/platform/users/${encodeURIComponent(userId)}/disable`, { method: "POST" });
}

export async function enablePlatformUser(userId: string): Promise<PlatformUserStatusResult> {
  return apiFetchJson<PlatformUserStatusResult>(`/platform/users/${encodeURIComponent(userId)}/enable`, { method: "POST" });
}

export function invalidatePlatformUsers(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: ["platform", "users"] });
}

export function usePlatformUsers(query: PlatformUsersQuery) {
  return useQuery({
    queryKey: qk.platformUsers(query),
    queryFn: () => fetchPlatformUsers(query),
    placeholderData: keepPreviousData,
  });
}

export function useDisablePlatformUser() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (userId: string) => disablePlatformUser(userId),
    onSuccess: () => invalidatePlatformUsers(queryClient),
  });
}

export function useEnablePlatformUser() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (userId: string) => enablePlatformUser(userId),
    onSuccess: () => invalidatePlatformUsers(queryClient),
  });
}
