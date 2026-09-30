/**
 * 运营配额与账单查询层（docs/plan/14 Wave B · B4，docs/rebuild/14 §2.3/§2.4）：
 *   `usePlatformQuotas(query)`   → GET    /platform/quotas                       全租户配额（含已用/上限/是否超额）
 *   `useUpsertTenantQuota()`     → PUT    /platform/tenants/{id}/quotas/{period}  设置/覆盖一个周期的配额
 *   `useDeleteTenantQuota()`     → DELETE /platform/tenants/{id}/quotas/{period}  删除（204）
 *   `usePlatformUsage(month)`    → GET    /platform/usage?month=YYYY-MM           租户 × 模型 × 月用量（`costCny` 可为 null = 未定价）
 *   `usePlatformTenantOptions()` → GET    /platform/tenants                       「新增配额」时选租户的下拉数据
 *
 * 全部要求运营会话（业务池令牌服务端返回 404）；类型一律取自生成的契约。校管看本校用量/配额走
 * `usage.ts`（`/usage*`），这里不重复。
 */
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import type { components, operations } from "../generated/schema";
import { apiFetch, apiFetchJson, jsonRequest } from "../http";
import { qk } from "./keys";

type Schemas = components["schemas"];

export type QuotaPeriod = Schemas["QuotaPeriod"];
export type QuotaOnExceed = Schemas["QuotaOnExceed"];
export type PlatformQuota = Schemas["PlatformQuotaOut"];
export type PlatformQuotaPage = Schemas["Page_PlatformQuotaOut_"];
export type PlatformQuotaLimits = Schemas["PlatformQuotaLimitsOut"];
export type PlatformQuotaBreach = Schemas["PlatformQuotaBreachOut"];
export type TenantQuotaIn = Schemas["TenantQuotaIn"];
export type TenantQuota = Schemas["TenantQuotaOut"];
export type PlatformUsageSummary = Schemas["PlatformUsageSummaryOut"];
export type PlatformUsageRow = Schemas["PlatformUsageRowOut"];
export type PlatformUsageSubtotal = Schemas["PlatformUsageSubtotalOut"];
export type PlatformUsageScope = Schemas["ModelProfileScope"];
export type PlatformQuotasQuery = NonNullable<operations["listPlatformQuotas"]["parameters"]["query"]>;

/** 「新增配额」下拉里的租户（只取 id/名称/状态）。 */
export interface PlatformTenantOption {
  id: string;
  name: string;
  status: string;
}

function tenantQuotaPath(tenantId: string, period: QuotaPeriod): string {
  return `/platform/tenants/${encodeURIComponent(tenantId)}/quotas/${encodeURIComponent(period)}`;
}

export async function fetchPlatformQuotas(query: PlatformQuotasQuery = {}): Promise<PlatformQuotaPage> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== "") params.set(key, String(value));
  }
  const search = params.toString();
  return apiFetchJson<PlatformQuotaPage>(search ? `/platform/quotas?${search}` : "/platform/quotas");
}

export async function putTenantQuota(tenantId: string, period: QuotaPeriod, body: TenantQuotaIn): Promise<TenantQuota> {
  return apiFetchJson<TenantQuota>(tenantQuotaPath(tenantId, period), jsonRequest(body, "PUT"));
}

export async function removeTenantQuota(tenantId: string, period: QuotaPeriod): Promise<void> {
  await apiFetch(tenantQuotaPath(tenantId, period), { method: "DELETE" });
}

export async function fetchPlatformUsage(month: string, tenantId?: string): Promise<PlatformUsageSummary> {
  const params = new URLSearchParams({ month });
  if (tenantId) params.set("tenantId", tenantId);
  return apiFetchJson<PlatformUsageSummary>(`/platform/usage?${params}`);
}

/** 翻页上限（每页 100 → 最多 5000 个租户）：只是防止服务端分页信息异常时死循环的保险丝。 */
const TENANT_OPTION_MAX_PAGES = 50;

/** 租户下拉的全部选项：逐页取完（服务端每页上限 100），不在第 100 个租户处悄悄截断。 */
export async function fetchPlatformTenantOptions(): Promise<PlatformTenantOption[]> {
  const options: PlatformTenantOption[] = [];
  for (let page = 1; page <= TENANT_OPTION_MAX_PAGES; page += 1) {
    const result = await apiFetchJson<Schemas["Page_TenantAdminOut_"]>(`/platform/tenants?pageSize=100&page=${page}`);
    options.push(...result.items.map((tenant) => ({ id: tenant.id, name: tenant.name, status: tenant.status })));
    if (page >= result.pagination.pageCount || result.items.length === 0) break;
  }
  return options;
}

export function usePlatformQuotas(query: PlatformQuotasQuery) {
  return useQuery({
    queryKey: qk.platformQuotaList(query),
    queryFn: () => fetchPlatformQuotas(query),
    placeholderData: keepPreviousData,
  });
}

export function useUpsertTenantQuota() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { tenantId: string; period: QuotaPeriod; body: TenantQuotaIn }) =>
      putTenantQuota(input.tenantId, input.period, input.body),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: qk.platformQuotas() }),
  });
}

export function useDeleteTenantQuota() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { tenantId: string; period: QuotaPeriod }) => removeTenantQuota(input.tenantId, input.period),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: qk.platformQuotas() }),
  });
}

export function usePlatformUsage(month: string, tenantId?: string) {
  return useQuery({
    queryKey: qk.platformUsage(month, tenantId),
    queryFn: () => fetchPlatformUsage(month, tenantId),
    placeholderData: keepPreviousData,
  });
}

export function usePlatformTenantOptions(enabled = true) {
  return useQuery({ queryKey: qk.platformTenantOptions(), queryFn: fetchPlatformTenantOptions, enabled });
}
