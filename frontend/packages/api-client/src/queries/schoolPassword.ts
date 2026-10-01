/**
 * 校管重置密码（docs/plan/14 R1）：
 *   `useSchoolMemberResetPassword()`   → POST /school/members/{userId}/reset-password      教师成员
 *   `useSchoolStudentResetPassword()`  → POST /school/students/{studentId}/reset-password  已关联账号的学生
 *
 * 管理员**自定义密码**：mutation 变量是 `{ id, newPassword }`，请求体带 `newPassword`，响应不回显密码
 * （`initialPassword` 为空）。不给 `newPassword` 则退回旧行为：由服务端生成一次性初始密码并随响应返回一次
 * （`gcTime: 0`，不写任何缓存，调用方关闭对话框时 `reset()`）。学生未关联账号 → 422 `student_has_no_account`。
 */
import { useMutation } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetchJson, jsonRequest } from "../http";

export type PasswordReset = components["schemas"]["PasswordResetOut"];

/** 重置密码的 mutation 变量：`newPassword` 省略 = 让服务端生成一次性初始密码。 */
export interface ResetPasswordVars {
  id: string;
  newPassword?: string;
}

/** 有新密码就带 JSON 请求体，没有就保持无请求体（旧行为）。 */
export function resetRequest(newPassword?: string) {
  return newPassword === undefined ? { method: "POST" } : jsonRequest({ newPassword });
}

export async function resetSchoolMemberPassword(userId: string, newPassword?: string): Promise<PasswordReset> {
  return apiFetchJson<PasswordReset>(
    `/school/members/${encodeURIComponent(userId)}/reset-password`,
    resetRequest(newPassword),
  );
}

export async function resetSchoolStudentPassword(studentId: string, newPassword?: string): Promise<PasswordReset> {
  return apiFetchJson<PasswordReset>(
    `/school/students/${encodeURIComponent(studentId)}/reset-password`,
    resetRequest(newPassword),
  );
}

export function useSchoolMemberResetPassword() {
  return useMutation({
    mutationFn: ({ id, newPassword }: ResetPasswordVars) => resetSchoolMemberPassword(id, newPassword),
    gcTime: 0,
  });
}

export function useSchoolStudentResetPassword() {
  return useMutation({
    mutationFn: ({ id, newPassword }: ResetPasswordVars) => resetSchoolStudentPassword(id, newPassword),
    gcTime: 0,
  });
}
