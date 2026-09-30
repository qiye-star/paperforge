/**
 * 运营端租户人员与班级关系（14 G1，R2）：
 *   `usePlatformTenantPeople(tenantId)` → GET /platform/tenants/{tenantId}/people
 *
 * 只读；默认不含已归档班级（`includeArchived=false`）。键挂在 `["platform","tenants"]` 前缀下，租户状态变化时随之失效。
 */
import { useQuery } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetchJson } from "../http";
import { qk } from "./keys";

type Schemas = components["schemas"];

export type TenantPeople = Schemas["TenantPeopleOut"];
export type PeopleClass = Schemas["PeopleClassOut"];
export type PeopleMember = Schemas["PeopleMemberOut"];
export type PeopleTeacherClass = Schemas["PeopleTeacherClassOut"];
export type PeopleCounts = Schemas["PeopleCountsOut"];

export async function fetchPlatformTenantPeople(tenantId: string): Promise<TenantPeople> {
  return apiFetchJson<TenantPeople>(`/platform/tenants/${encodeURIComponent(tenantId)}/people`);
}

export function usePlatformTenantPeople(tenantId: string | null) {
  return useQuery({
    queryKey: qk.platformTenantPeople(tenantId ?? ""),
    queryFn: () => fetchPlatformTenantPeople(tenantId as string),
    enabled: Boolean(tenantId),
  });
}
