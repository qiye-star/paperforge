/**
 * 模型用量查询层（docs/rebuild/10c §2.3）：
 *   `useUsageSummary(month)` → GET /usage/summary?month=YYYY-MM  指标卡、按天序列、按模型汇总（一次拿全）
 *   `useUsageRecords(query)` → GET /usage                        调用明细（分页）
 *   `useQuotaStatus()`       → GET /usage/quota                  配额状态（教师也可见，租户级聚合）
 *
 * 教师只看得到自己的调用、学校管理员看全校——过滤在服务端（`usage_visibility`），这里不做任何裁剪。
 */
import { keepPreviousData, useQuery } from "@tanstack/react-query";

import type { components, operations } from "../generated/schema";
import { apiFetchJson } from "../http";
import { qk } from "./keys";

type Schemas = components["schemas"];

export type UsageSummary = Schemas["UsageSummaryOut"];
export type UsageProfileSummary = Schemas["UsageProfileSummaryOut"];
export type UsageTotals = Schemas["UsageTotalsOut"];
export type UsageDay = Schemas["UsageDayOut"];
export type UsageRecord = Schemas["UsageRecordOut"];
export type UsageRecordPage = Schemas["Page_UsageRecordOut_"];
export type UsagePurpose = UsageRecord["purpose"];
export type QuotaStatus = Schemas["QuotaStatusOut"];
export type QuotaPeriodStatus = Schemas["QuotaPeriodStatusOut"];

export type UsageRecordsQuery = NonNullable<operations["listUsageRecords"]["parameters"]["query"]>;

export async function fetchUsageSummary(month: string): Promise<UsageSummary> {
  return apiFetchJson<UsageSummary>(`/usage/summary?${new URLSearchParams({ month })}`);
}

export async function fetchUsageRecords(query: UsageRecordsQuery = {}): Promise<UsageRecordPage> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== "") params.set(key, String(value));
  }
  const search = params.toString();
  return apiFetchJson<UsageRecordPage>(search ? `/usage?${search}` : "/usage");
}

export async function fetchQuotaStatus(): Promise<QuotaStatus> {
  return apiFetchJson<QuotaStatus>("/usage/quota");
}

export function useUsageSummary(month: string) {
  return useQuery({ queryKey: qk.usageSummary(month), queryFn: () => fetchUsageSummary(month) });
}

export function useUsageRecords(query: UsageRecordsQuery) {
  return useQuery({
    queryKey: qk.usageRecords(query),
    queryFn: () => fetchUsageRecords(query),
    placeholderData: keepPreviousData,
  });
}

export function useQuotaStatus() {
  return useQuery({ queryKey: qk.usageQuota(), queryFn: fetchQuotaStatus });
}
