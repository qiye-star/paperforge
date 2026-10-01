/**
 * 绑定 / 解绑学生账号的邮箱（校管 / 任教教师）：
 *   `setStudentEmail(studentId, email)` → PUT /school/students/{studentId}/email   `email: null` = 解绑（换回系统占位邮箱）
 *
 * 邮箱已被他人使用 → 409 `email_taken`；学生还没有账号 → 422 `student_has_no_account`；
 * 账号服务找不到该账号 → 422 `user_not_resettable`；未配置 503、上游失败 502。
 * 成功后失效字面量前缀 `["classes"]`（名册里的邮箱）。
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetchJson, jsonRequest } from "../http";

export type StudentEmailResult = components["schemas"]["StudentEmailOut"];

export interface SetStudentEmailVars {
  studentId: string;
  /** 真实邮箱；`null` = 解绑。 */
  email: string | null;
}

export async function setStudentEmail(studentId: string, email: string | null): Promise<StudentEmailResult> {
  return apiFetchJson<StudentEmailResult>(
    `/school/students/${encodeURIComponent(studentId)}/email`,
    jsonRequest({ email }, "PUT"),
  );
}

export function useSetStudentEmail() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ studentId, email }: SetStudentEmailVars) => setStudentEmail(studentId, email),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["classes"] });
    },
  });
}
