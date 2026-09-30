/**
 * 审计日志查询层（docs/rebuild/14，计划 Wave C / FC1）：
 *
 *   `usePlatformAuditLogs(query)` → GET /platform/audit-logs   运营：tenantId/action/since/until/actorUserId
 *   `useSchoolAuditLogs(query)`   → GET /school/audit-logs     校管：本校，无 tenantId（租户来自会话）
 *
 * `detail` 已由服务端脱敏，前端原样展示。
 */
import { keepPreviousData, useQuery } from "@tanstack/react-query";

import type { components, operations } from "../generated/schema";
import { apiFetchJson } from "../http";
import { qk } from "./keys";
import { platformQueryString } from "./platformTenants";

export type AuditLogItem = components["schemas"]["AuditLogItemOut"];
export type AuditLogPage = components["schemas"]["Page_AuditLogItemOut_"];
export type PlatformAuditLogsQuery = NonNullable<operations["listPlatformAuditLogs"]["parameters"]["query"]>;
export type SchoolAuditLogsQuery = NonNullable<operations["listSchoolAuditLogs"]["parameters"]["query"]>;

export async function fetchPlatformAuditLogs(query: PlatformAuditLogsQuery = {}): Promise<AuditLogPage> {
  const search = platformQueryString(query);
  return apiFetchJson<AuditLogPage>(search ? `/platform/audit-logs?${search}` : "/platform/audit-logs");
}

export async function fetchSchoolAuditLogs(query: SchoolAuditLogsQuery = {}): Promise<AuditLogPage> {
  const search = platformQueryString(query);
  return apiFetchJson<AuditLogPage>(search ? `/school/audit-logs?${search}` : "/school/audit-logs");
}

export function usePlatformAuditLogs(query: PlatformAuditLogsQuery) {
  return useQuery({
    queryKey: qk.platformAuditLogs(query),
    queryFn: () => fetchPlatformAuditLogs(query),
    placeholderData: keepPreviousData,
  });
}

export function useSchoolAuditLogs(query: SchoolAuditLogsQuery) {
  return useQuery({
    queryKey: qk.schoolAuditLogs(query),
    queryFn: () => fetchSchoolAuditLogs(query),
    placeholderData: keepPreviousData,
  });
}
