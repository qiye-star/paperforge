/**
 * `GET /tenant/settings`（`teacherMode`：个人/学校模式）。契约里这个端点是真的（进了 OpenAPI），
 * 但后端处理函数目前 `raise NotImplementedYetError(stage="10")`——**501**。
 *
 * `queryFn` 只在 501（"这个端点还不存在"）时落回默认值 `"personal"`（与旧系统
 * `getTeacherMode()` 的默认值语义一致）。**其它失败一律原样抛出**——401/403/404/网络错误
 * 都可能意味着"这个教师其实用的是学校模式，只是这次没读到"，静默回落到个人模式会渲染出一套
 * 错误的界面（个人模式的题库入口 vs 学校模式的班级/作业入口），比一个可见的错误糟得多。
 * 端点真正实现之后，这条 501 分支自然不再触发，不需要改一行。
 *
 * 契约里没有 PATCH（不是"没实现"，是压根没有这个操作），所以本阶段没有对应的 mutation——
 * 个人/学校模式切换按钮跟着一起没有。
 */
import { useQuery } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { ApiError } from "../errors";
import { apiFetchJson } from "../http";
import { qk } from "./keys";

export type TenantSettings = components["schemas"]["TenantSettingsOut"];

const FALLBACK_SETTINGS: TenantSettings = { teacherMode: "personal" };

/** 501 = 端点尚未实现（`not_implemented`）；只有这一种情况可以静默回落。 */
function isNotImplemented(error: unknown): boolean {
  return error instanceof ApiError && error.status === 501;
}

/**
 * 导出仅为单测可断言「只有 501 才回落」；生产路径是下面的 `useTenantSettings`。
 */
export async function fetchTenantSettingsWithFallback(): Promise<TenantSettings> {
  try {
    return await apiFetchJson<TenantSettings>("/tenant/settings");
  } catch (error) {
    if (isNotImplemented(error)) return FALLBACK_SETTINGS;
    throw error;
  }
}

export function useTenantSettings(options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: qk.tenantSettings(),
    queryFn: fetchTenantSettingsWithFallback,
    enabled: options.enabled ?? true,
  });
}

/** `enabled: false` 时不发请求（运营会话没有租户，`/tenant/settings` 注定失败），返回默认值且 isLoading 为 false。 */
export function useTeacherMode(options: { enabled?: boolean } = {}): { teacherMode: TenantSettings["teacherMode"]; isLoading: boolean } {
  const { data, isLoading } = useTenantSettings(options);
  return { teacherMode: data?.teacherMode ?? FALLBACK_SETTINGS.teacherMode, isLoading };
}
