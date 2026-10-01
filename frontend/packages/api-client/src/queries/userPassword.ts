/**
 * 重置密码（14 G1，R1）：
 *   `usePlatformResetPassword()` → POST /platform/users/{userId}/reset-password   运营重置任意用户
 *
 * 变量是 `{ id, newPassword }`：给了 `newPassword` 就是运营自定义密码（响应不回显）；不给则服务端生成一次性初始密码，
 * 此时响应里的密码**只出现这一次**——mutation 的 `gcTime` 为 0，调用方在对话框关闭 / 卸载时 `reset()`，
 * 密码不进 query 缓存、不落任何存储。不失效任何列表（重置不改变列表里的字段）。
 */
import { useMutation } from "@tanstack/react-query";

import { apiFetchJson } from "../http";

import { resetRequest, type PasswordReset, type ResetPasswordVars } from "./schoolPassword";

export async function resetPlatformUserPassword(userId: string, newPassword?: string): Promise<PasswordReset> {
  return apiFetchJson<PasswordReset>(
    `/platform/users/${encodeURIComponent(userId)}/reset-password`,
    resetRequest(newPassword),
  );
}

export function usePlatformResetPassword() {
  return useMutation({
    mutationFn: ({ id, newPassword }: ResetPasswordVars) => resetPlatformUserPassword(id, newPassword),
    gcTime: 0,
  });
}
