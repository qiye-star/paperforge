/**
 * 校管「人员关系」查询层（docs/plan/14 R2）：
 *   `useSchoolPeople({includeArchived})` → GET /school/people   管理员 / 教师 / 班级 / 学生计数 + 教师-班级任教关系
 *
 * 只读、可被成员 / 名册写操作失效（键在 `["school","people"]` 前缀下）。
 */
import { useQuery } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetchJson } from "../http";
import { qk } from "./keys";

type Schemas = components["schemas"];

export type SchoolPeople = Schemas["TenantPeopleOut"];
export type SchoolPeopleMember = Schemas["PeopleMemberOut"];
export type SchoolPeopleClass = Schemas["PeopleClassOut"];
export type SchoolPeopleTeacherClass = Schemas["PeopleTeacherClassOut"];
export type SchoolPeopleCounts = Schemas["PeopleCountsOut"];

export async function fetchSchoolPeople(includeArchived = false): Promise<SchoolPeople> {
  return apiFetchJson<SchoolPeople>(includeArchived ? "/school/people?includeArchived=true" : "/school/people");
}

export function useSchoolPeople(options: { includeArchived?: boolean; enabled?: boolean } = {}) {
  const includeArchived = options.includeArchived ?? false;
  return useQuery({
    queryKey: qk.schoolPeople(includeArchived),
    queryFn: () => fetchSchoolPeople(includeArchived),
    enabled: options.enabled ?? true,
  });
}
