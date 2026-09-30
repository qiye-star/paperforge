/**
 * 重置密码（14 G1，R1）：
 *   `usePlatformResetPassword()` → POST /platform/users/{userId}/reset-password   运营重置任意用户
 *
 * **响应含一次性初始密码**：mutation 的 `gcTime` 为 0，调用方在对话框关闭 / 卸载时 `reset()`，密码不进 query 缓存、不落任何存储。
 * 不失效任何列表（重置不改变列表里的字段）。
 */
import { useMutation } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetchJson } from "../http";

export type PasswordReset = components["schemas"]["PasswordResetOut"];

export async function resetPlatformUserPassword(userId: string): Promise<PasswordReset> {
  return apiFetchJson<PasswordReset>(`/platform/users/${encodeURIComponent(userId)}/reset-password`, { method: "POST" });
}

export function usePlatformResetPassword() {
  return useMutation({
    mutationFn: (userId: string) => resetPlatformUserPassword(userId),
    gcTime: 0,
  });
}
