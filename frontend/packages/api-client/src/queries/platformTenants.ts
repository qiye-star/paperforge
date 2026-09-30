/**
 * 平台运营的租户管理查询层（docs/rebuild/14 §2.1，计划 Wave B / FB1）：
 *
 *   `fetchPlatformTenants(query)`/`usePlatformTenants(query)` → GET  /platform/tenants           分页 + q/status/kind/includeDeleted
 *   `fetchPlatformTenant(id)`/`usePlatformTenant(id)`         → GET  /platform/tenants/{id}
 *   `createPlatformTenant(body)`                              → POST /platform/tenants           201，一次性返回初始密码
 *   `updatePlatformTenant(id, body)`                          → PATCH /platform/tenants/{id}
 *   `disable/enable/softDelete/restorePlatformTenant`         → POST /platform/tenants/{id}/{disable|enable|soft-delete|restore}
 *
 * 写操作全部失效字面量前缀 `["platform","tenants"]` 与 `["platform","users"]`（租户状态会改变用户列表里的成员状态）。
 * **创建租户的响应含一次性初始密码**：mutation 的 `gcTime` 设为 0，组件卸载后结果立刻从 MutationCache 清掉，
 * 密码不写入 query 缓存，也不做任何持久化（组件自己在对话框关闭时清空局部状态）。
 * 类型一律取自生成的 `components["schemas"]`。
 */
import { keepPreviousData, useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";

import type { components, operations } from "../generated/schema";
import { apiFetchJson, jsonRequest } from "../http";
import { qk } from "./keys";

type Schemas = components["schemas"];

export type PlatformTenant = Schemas["TenantAdminOut"];
export type PlatformTenantPage = Schemas["Page_TenantAdminOut_"];
export type PlatformTenantCreateRequest = Schemas["TenantCreateIn"];
export type PlatformTenantCreated = Schemas["TenantCreatedOut"];
export type PlatformTenantInvitation = Schemas["TenantInvitationOut"];
export type PlatformTenantUpdateRequest = Schemas["TenantUpdateIn"];
export type PlatformTenantSoftDeleteRequest = Schemas["TenantSoftDeleteIn"];
export type PlatformTenantsQuery = NonNullable<operations["listPlatformTenants"]["parameters"]["query"]>;

function tenantPath(tenantId: string): string {
  return `/platform/tenants/${encodeURIComponent(tenantId)}`;
}

/** 把过滤对象拼成查询串；跳过 undefined / null / 空串（`false` 保留，`includeDeleted=false` 也照发）。 */
export function platformQueryString(query: object): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== "") params.set(key, String(value));
  }
  return params.toString();
}

export async function fetchPlatformTenants(query: PlatformTenantsQuery = {}): Promise<PlatformTenantPage> {
  const search = platformQueryString(query);
  return apiFetchJson<PlatformTenantPage>(search ? `/platform/tenants?${search}` : "/platform/tenants");
}

export async function fetchPlatformTenant(tenantId: string): Promise<PlatformTenant> {
  return apiFetchJson<PlatformTenant>(tenantPath(tenantId));
}

/** 201；`initialPassword` 只在这一次响应里出现（Casdoor 管理凭据未配置时是 503 `casdoor_admin_unavailable`）。 */
export async function createPlatformTenant(body: PlatformTenantCreateRequest): Promise<PlatformTenantCreated> {
  return apiFetchJson<PlatformTenantCreated>("/platform/tenants", jsonRequest(body, "POST"));
}

export async function updatePlatformTenant(tenantId: string, body: PlatformTenantUpdateRequest): Promise<PlatformTenant> {
  return apiFetchJson<PlatformTenant>(tenantPath(tenantId), jsonRequest(body, "PATCH"));
}

export async function disablePlatformTenant(tenantId: string): Promise<PlatformTenant> {
  return apiFetchJson<PlatformTenant>(`${tenantPath(tenantId)}/disable`, { method: "POST" });
}

export async function enablePlatformTenant(tenantId: string): Promise<PlatformTenant> {
  return apiFetchJson<PlatformTenant>(`${tenantPath(tenantId)}/enable`, { method: "POST" });
}

/** `confirmName` 必须与租户名称一致，否则 422 `tenant_name_mismatch`。 */
export async function softDeletePlatformTenant(
  tenantId: string,
  body: PlatformTenantSoftDeleteRequest,
): Promise<PlatformTenant> {
  return apiFetchJson<PlatformTenant>(`${tenantPath(tenantId)}/soft-delete`, jsonRequest(body, "POST"));
}

/** 90 天内可恢复，之后 409 `tenant_restore_window_passed`。 */
export async function restorePlatformTenant(tenantId: string): Promise<PlatformTenant> {
  return apiFetchJson<PlatformTenant>(`${tenantPath(tenantId)}/restore`, { method: "POST" });
}

/** 租户域写操作共用的失效目标（导出成纯函数，便于用真 `QueryClient` + `vi.spyOn` 单测）。 */
export function invalidatePlatformTenants(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: ["platform", "tenants"] });
  void queryClient.invalidateQueries({ queryKey: ["platform", "users"] });
}

export function usePlatformTenants(query: PlatformTenantsQuery) {
  return useQuery({
    queryKey: qk.platformTenants(query),
    queryFn: () => fetchPlatformTenants(query),
    placeholderData: keepPreviousData,
  });
}

export function usePlatformTenant(tenantId: string | null) {
  return useQuery({
    queryKey: qk.platformTenant(tenantId ?? ""),
    queryFn: () => fetchPlatformTenant(tenantId as string),
    enabled: Boolean(tenantId),
  });
}

export function useCreatePlatformTenant() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: PlatformTenantCreateRequest) => createPlatformTenant(body),
    // 结果里有一次性初始密码：不在 MutationCache 里多留一刻。
    gcTime: 0,
    onSuccess: () => invalidatePlatformTenants(queryClient),
  });
}

export function useUpdatePlatformTenant() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: { tenantId: string; body: PlatformTenantUpdateRequest }) =>
      updatePlatformTenant(vars.tenantId, vars.body),
    onSuccess: () => invalidatePlatformTenants(queryClient),
  });
}

export function useDisablePlatformTenant() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (tenantId: string) => disablePlatformTenant(tenantId),
    onSuccess: () => invalidatePlatformTenants(queryClient),
  });
}

export function useEnablePlatformTenant() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (tenantId: string) => enablePlatformTenant(tenantId),
    onSuccess: () => invalidatePlatformTenants(queryClient),
  });
}

export function useSoftDeletePlatformTenant() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: { tenantId: string; confirmName: string }) =>
      softDeletePlatformTenant(vars.tenantId, { confirmName: vars.confirmName }),
    onSuccess: () => invalidatePlatformTenants(queryClient),
  });
}

export function useRestorePlatformTenant() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (tenantId: string) => restorePlatformTenant(tenantId),
    onSuccess: () => invalidatePlatformTenants(queryClient),
  });
}
