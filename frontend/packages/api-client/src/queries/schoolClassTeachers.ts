/**
 * 14-FC2：校管给班级分配任教教师（`PUT /school/classes/{classId}/teachers`，operationId `replaceClassTeachers`）与
 * 任教教师选择器的候选（`GET /school/members?role=teacher`，全量翻页）。
 *
 * 班级详情（`GET /classes/{id}`）不带任教教师，当前任教情况从成员列表的 `classes[]`（classId / role / isHead）反推。
 * 写成功后失效 `["classes"]`（`myRole` 会变）与 `["school","members"]`（成员的任教班级列表）。
 * 服务端校验失败是 422 `class_teachers_invalid`（重复 / 无 lead / 成员不是本校可用教师，后者带 `extra.userIds`）。
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetchJson, jsonRequest } from "../http";
import { invalidateClasses } from "./classes";
import { qk } from "./keys";

type Schemas = components["schemas"];

export type ClassTeacherCandidate = Schemas["SchoolMemberOut"];
export type ClassTeachersIn = Schemas["ClassTeachersIn"];
export type ClassTeacherIn = Schemas["ClassTeacherIn"];
export type ClassTeachersOut = Schemas["ClassTeachersOut"];

const PAGE_SIZE = 100;
/** 一个学校的教师数远小于 100 × 20；翻页上限只是防御死循环。 */
const MAX_PAGES = 20;

/** 本校全部教师成员（含已停用，用于回填当前任教；选择器自己过滤 `status === "active"`）。 */
export async function fetchSchoolTeacherOptions(): Promise<ClassTeacherCandidate[]> {
  const all: ClassTeacherCandidate[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const result = await apiFetchJson<Schemas["Page_SchoolMemberOut_"]>(
      `/school/members?role=teacher&page=${page}&pageSize=${PAGE_SIZE}`,
    );
    all.push(...result.items);
    if (page >= result.pagination.pageCount) break;
  }
  return all;
}

export async function replaceClassTeachers(classId: string, body: ClassTeachersIn): Promise<ClassTeachersOut> {
  return apiFetchJson<ClassTeachersOut>(
    `/school/classes/${encodeURIComponent(classId)}/teachers`,
    jsonRequest(body, "PUT"),
  );
}

export function useSchoolTeacherOptions(enabled = true) {
  return useQuery({ queryKey: qk.classTeacherOptions(), queryFn: fetchSchoolTeacherOptions, enabled });
}

export function useReplaceClassTeachers() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { classId: string; body: ClassTeachersIn }) => replaceClassTeachers(input.classId, input.body),
    onSuccess: () => {
      invalidateClasses(queryClient);
      void queryClient.invalidateQueries({ queryKey: ["school", "members"] });
    },
  });
}
