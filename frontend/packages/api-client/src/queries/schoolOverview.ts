/** 校管概览：GET /school/reports/overview（14 Wave C / FC1；报表页可复用同一 key）。 */
import { useQuery } from "@tanstack/react-query";

import type { components, operations } from "../generated/schema";
import { apiFetchJson } from "../http";
import { qk } from "./keys";
import { platformQueryString } from "./platformTenants";

export type SchoolOverview = components["schemas"]["SchoolOverviewOut"];
export type SchoolWeakTag = components["schemas"]["WeakTagOut"];
export type SchoolOverviewQuery = NonNullable<operations["getSchoolReportOverview"]["parameters"]["query"]>;

export async function fetchSchoolOverview(query: SchoolOverviewQuery = {}): Promise<SchoolOverview> {
  const search = platformQueryString(query);
  return apiFetchJson<SchoolOverview>(search ? `/school/reports/overview?${search}` : "/school/reports/overview");
}

export function useSchoolOverview(query: SchoolOverviewQuery = {}) {
  return useQuery({ queryKey: qk.schoolOverview(query), queryFn: () => fetchSchoolOverview(query) });
}
