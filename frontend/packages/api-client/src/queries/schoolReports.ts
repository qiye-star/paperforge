/**
 * 学校报表查询层（docs/plan/14 Wave C · C4，docs/rebuild/14 §3.4，仅学校管理员会话可用；教师 / 学生访问服务端返回 404）：
 *   `useSchoolAssignments(query)`      → GET /school/assignments            全校作业列表（含完成情况；分页）
 *   `useSchoolReportOverview(range)`   → GET /school/reports/overview       完成率、平均得分率、分数分布、最薄弱知识点
 *   `useSchoolReportClasses(range)`    → GET /school/reports/classes        各班完成率 / 平均得分率 / 分布
 *   `useSchoolReportMastery(query)`    → GET /school/reports/mastery        班级 × 知识点掌握矩阵（`rate` 可为 null = 暂无数据）
 *   `useSchoolReportTeachers(range)`   → GET /school/reports/teachers       教师使用情况（`modelCostCny` 可为 null = 未定价）
 *
 * `since`/`until` 是作业创建时间的闭区间（ISO 日期或时间）；空值不进查询串。类型取自生成的契约。
 */
import { keepPreviousData, useQuery } from "@tanstack/react-query";

import type { components, operations } from "../generated/schema";
import { apiFetchJson } from "../http";
import { qk } from "./keys";

type Schemas = components["schemas"];

export type SchoolAssignment = Schemas["SchoolAssignmentOut"];
export type SchoolAssignmentPage = Schemas["Page_SchoolAssignmentOut_"];
export type SchoolOverview = Schemas["SchoolOverviewOut"];
export type SchoolClasses = Schemas["SchoolClassesOut"];
export type SchoolClassReport = Schemas["ClassReportOut"];
export type SchoolMastery = Schemas["SchoolMasteryOut"];
export type SchoolMasteryRow = Schemas["MasteryRowOut"];
export type SchoolMasteryCell = Schemas["MasteryCellOut"];
export type SchoolTeachers = Schemas["SchoolTeachersOut"];
export type SchoolTeacherUsage = Schemas["TeacherUsageOut"];
export type DistributionBucket = Schemas["DistributionBucketOut"];
export type WeakTag = Schemas["WeakTagOut"];

export type SchoolReportRange = NonNullable<operations["getSchoolReportOverview"]["parameters"]["query"]>;
export type SchoolMasteryQuery = NonNullable<operations["getSchoolReportMastery"]["parameters"]["query"]>;
export type SchoolAssignmentsQuery = NonNullable<operations["listSchoolAssignments"]["parameters"]["query"]>;

function withSearch(path: string, query: object): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== "") params.set(key, String(value));
  }
  const search = params.toString();
  return search ? `${path}?${search}` : path;
}

export async function fetchSchoolAssignments(query: SchoolAssignmentsQuery = {}): Promise<SchoolAssignmentPage> {
  return apiFetchJson<SchoolAssignmentPage>(withSearch("/school/assignments", query));
}

export async function fetchSchoolReportOverview(range: SchoolReportRange = {}): Promise<SchoolOverview> {
  return apiFetchJson<SchoolOverview>(withSearch("/school/reports/overview", range));
}

export async function fetchSchoolReportClasses(range: SchoolReportRange = {}): Promise<SchoolClasses> {
  return apiFetchJson<SchoolClasses>(withSearch("/school/reports/classes", range));
}

export async function fetchSchoolReportMastery(query: SchoolMasteryQuery = {}): Promise<SchoolMastery> {
  return apiFetchJson<SchoolMastery>(withSearch("/school/reports/mastery", query));
}

export async function fetchSchoolReportTeachers(range: SchoolReportRange = {}): Promise<SchoolTeachers> {
  return apiFetchJson<SchoolTeachers>(withSearch("/school/reports/teachers", range));
}

export function useSchoolAssignments(query: SchoolAssignmentsQuery) {
  return useQuery({
    queryKey: qk.schoolAssignments(query),
    queryFn: () => fetchSchoolAssignments(query),
    placeholderData: keepPreviousData,
  });
}

export function useSchoolReportOverview(range: SchoolReportRange) {
  return useQuery({
    queryKey: qk.schoolReport("overview", range),
    queryFn: () => fetchSchoolReportOverview(range),
    placeholderData: keepPreviousData,
  });
}

export function useSchoolReportClasses(range: SchoolReportRange) {
  return useQuery({
    queryKey: qk.schoolReport("classes", range),
    queryFn: () => fetchSchoolReportClasses(range),
    placeholderData: keepPreviousData,
  });
}

export function useSchoolReportMastery(query: SchoolMasteryQuery) {
  return useQuery({
    queryKey: qk.schoolReport("mastery", query),
    queryFn: () => fetchSchoolReportMastery(query),
    placeholderData: keepPreviousData,
  });
}

export function useSchoolReportTeachers(range: SchoolReportRange) {
  return useQuery({
    queryKey: qk.schoolReport("teachers", range),
    queryFn: () => fetchSchoolReportTeachers(range),
    placeholderData: keepPreviousData,
  });
}
