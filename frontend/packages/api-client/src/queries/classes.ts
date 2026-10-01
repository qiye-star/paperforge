/**
 * 班级读写查询层（docs/rebuild/13 Task 9，契约 §4.1）：
 *
 *   `fetchStudentAccounts()`/`useStudentAccounts()`         → GET  /classes/student-accounts   可关联的本租户学生账号
 *   `fetchClasses()`/`useClasses()`                         → GET  /classes?includeArchived=    我任教的班级
 *   `createClass(body)`                                     → POST /classes                     建班；同学年重名 409 duplicate_name
 *   `fetchClass(id)`/`useClass(id)`                          → GET  /classes/{id}                班级详情（含花名册）
 *   `updateClass(id, patch)`                                 → PATCH /classes/{id}               改名/年级/学科/学年/归档
 *   `addClassStudent(id, body)`                              → POST /classes/{id}/students        手工加一名学生（带 `username` 则同时开通账号，响应含一次性初始密码）
 *   `removeClassStudent(id, studentId)`                      → DELETE /classes/{id}/students/{studentId}   204，只删班级关联
 *   `linkStudentAccount(id, studentId, body)`                → PUT  /classes/{id}/students/{studentId}/account   关联/解除账号
 *
 * 写操作全部失效字面量前缀 `["classes"]`（`qk.classesList(…)`/`qk.class(id)`/`qk.studentAccounts()`
 * 的公共前缀，照 `papers.ts`/`questionBulk.ts` 的既有取舍）——班级管理是低频操作，没有必要
 * 做逐字段的乐观缓存修补。
 *
 * 类型一律从生成的 `components["schemas"]` 取（frontend/CLAUDE.md 硬规则），不手抄。
 */
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetch, apiFetchJson, jsonRequest } from "../http";
import { qk } from "./keys";

type Schemas = components["schemas"];

export type StudentAccount = Schemas["StudentAccountOut"];
export type ClassSummary = Schemas["ClassSummaryOut"];
export type ClassDetail = Schemas["ClassDetailOut"];
export type ClassStudent = Schemas["ClassStudentOut"];
/** 加学生的响应：花名册行 + 本次开通账号时的 `username` / `initialPassword`（一次性，只此一次）。 */
export type AddedClassStudent = Schemas["AddedClassStudentOut"];
export type ClassCreateRequest = Schemas["ClassCreateRequest"];
export type ClassUpdateRequest = Schemas["ClassUpdateRequest"];
export type AddClassStudentRequest = Schemas["AddClassStudentRequest"];
export type LinkStudentAccountRequest = Schemas["LinkStudentAccountRequest"];

function classPath(classId: string): string {
  return `/classes/${encodeURIComponent(classId)}`;
}

export async function fetchStudentAccounts(): Promise<StudentAccount[]> {
  return apiFetchJson<StudentAccount[]>("/classes/student-accounts");
}

export async function fetchClasses(includeArchived = false): Promise<ClassSummary[]> {
  return apiFetchJson<ClassSummary[]>(`/classes?includeArchived=${includeArchived ? "true" : "false"}`);
}

export async function fetchClass(classId: string): Promise<ClassDetail> {
  return apiFetchJson<ClassDetail>(classPath(classId));
}

/** 建班；自动成为该班 `lead`（R21）。 */
export async function createClass(body: ClassCreateRequest): Promise<ClassSummary> {
  return apiFetchJson<ClassSummary>("/classes", jsonRequest(body, "POST"));
}

/** 全部字段可选，只传要改的几项即可（`archived` 用 `undefined` 区分"不改"）。 */
export async function updateClass(classId: string, patch: ClassUpdateRequest): Promise<ClassSummary> {
  return apiFetchJson<ClassSummary>(classPath(classId), jsonRequest(patch, "PATCH"));
}

/**
 * 按 `(tenant, studentNo)` upsert 姓名；已在班 409 `duplicate_name`。
 * 带 `username` 时同时在账号服务建号并返回一次性初始密码：用户名被占 409 `username_taken`、学生已有账号 409
 * `student_already_has_account`、账号服务未配置 503 `casdoor_admin_unavailable`。
 */
export async function addClassStudent(classId: string, body: AddClassStudentRequest): Promise<AddedClassStudent> {
  return apiFetchJson<AddedClassStudent>(`${classPath(classId)}/students`, jsonRequest(body, "POST"));
}

/** 204；只删 `class_students` 关联，不删学生档案。 */
export async function removeClassStudent(classId: string, studentId: string): Promise<void> {
  await apiFetch(`${classPath(classId)}/students/${encodeURIComponent(studentId)}`, { method: "DELETE" });
}

/** `userId: null` 解除关联；账号须是本租户 `role=student` 且未关联别的学生行，否则 409 `student_account_linked`。 */
export async function linkStudentAccount(
  classId: string,
  studentId: string,
  body: LinkStudentAccountRequest,
): Promise<ClassStudent> {
  return apiFetchJson<ClassStudent>(
    `${classPath(classId)}/students/${encodeURIComponent(studentId)}/account`,
    jsonRequest(body, "PUT"),
  );
}

export function useStudentAccounts() {
  return useQuery({ queryKey: qk.studentAccounts(), queryFn: fetchStudentAccounts });
}

/**
 * 班级列表的 query 配置：key 带 `includeArchived`（`qk.classesList`，终审 C-I1）——两个取值各自一个缓存条目。
 * 导出成纯函数以便不渲染 React 也能用真 `QueryClient` 单测。
 */
export function classesListQuery(includeArchived = false) {
  return { queryKey: qk.classesList(includeArchived), queryFn: () => fetchClasses(includeArchived) };
}

export function useClasses(includeArchived = false) {
  return useQuery(classesListQuery(includeArchived));
}

export function useClass(classId: string | null) {
  return useQuery({
    queryKey: qk.class(classId ?? ""),
    queryFn: () => fetchClass(classId as string),
    enabled: Boolean(classId),
  });
}

/**
 * 班级域写操作共用的失效目标：字面量前缀 `["classes"]`（涵盖 `qk.classesList(…)`/`qk.class(id)`/
 * `qk.studentAccounts()`）。导出成纯函数以便用真 `QueryClient` + `vi.spyOn` 独立单测。
 */
export function invalidateClasses(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: ["classes"] });
}

export function useCreateClass() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: ClassCreateRequest) => createClass(body),
    onSuccess: () => invalidateClasses(queryClient),
  });
}

export function useUpdateClass() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { classId: string; patch: ClassUpdateRequest }) => updateClass(input.classId, input.patch),
    onSuccess: () => invalidateClasses(queryClient),
  });
}

export function useAddClassStudent() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { classId: string; body: AddClassStudentRequest }) =>
      addClassStudent(input.classId, input.body),
    // 结果里可能有一次性初始密码：不在 MutationCache 里多留一刻（调用方关闭对话框时自己清局部状态）。
    gcTime: 0,
    onSuccess: () => invalidateClasses(queryClient),
  });
}

export function useRemoveClassStudent() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { classId: string; studentId: string }) =>
      removeClassStudent(input.classId, input.studentId),
    onSuccess: () => invalidateClasses(queryClient),
  });
}

export function useLinkStudentAccount() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { classId: string; studentId: string; body: LinkStudentAccountRequest }) =>
      linkStudentAccount(input.classId, input.studentId, input.body),
    onSuccess: () => invalidateClasses(queryClient),
  });
}
