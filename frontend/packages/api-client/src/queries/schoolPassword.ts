/**
 * 校管重置密码（docs/plan/14 R1）：
 *   `useSchoolMemberResetPassword()`   → POST /school/members/{userId}/reset-password      教师成员
 *   `useSchoolStudentResetPassword()`  → POST /school/students/{studentId}/reset-password  已关联账号的学生
 *
 * 响应里的 `initialPassword` 只出现这一次，服务端不存明文：mutation `gcTime: 0`，不写任何缓存，
 * 调用方在对话框关闭时 `reset()` 并清掉局部 state。学生未关联账号 → 422 `student_has_no_account`。
 */
import { useMutation } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetchJson } from "../http";

export type PasswordReset = components["schemas"]["PasswordResetOut"];

export async function resetSchoolMemberPassword(userId: string): Promise<PasswordReset> {
  return apiFetchJson<PasswordReset>(`/school/members/${encodeURIComponent(userId)}/reset-password`, { method: "POST" });
}

export async function resetSchoolStudentPassword(studentId: string): Promise<PasswordReset> {
  return apiFetchJson<PasswordReset>(`/school/students/${encodeURIComponent(studentId)}/reset-password`, { method: "POST" });
}

export function useSchoolMemberResetPassword() {
  return useMutation({ mutationFn: (userId: string) => resetSchoolMemberPassword(userId), gcTime: 0 });
}

export function useSchoolStudentResetPassword() {
  return useMutation({ mutationFn: (studentId: string) => resetSchoolStudentPassword(studentId), gcTime: 0 });
}
