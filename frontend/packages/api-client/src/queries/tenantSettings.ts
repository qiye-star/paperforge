/**
 * `GET /tenant/settings`（`teacherMode`：个人/学校模式）。契约里这个端点是真的（进了 OpenAPI），
 * 但后端处理函数目前 `raise NotImplementedYetError(stage="10")`——501。
 *
 * `queryFn` 因此**永远 resolve**，不 reject：请求成功就用真实值，失败（501 或任何网络问题）
 * 就落回默认值 `"personal"`（与旧系统 `getTeacherMode()` 的默认值语义一致）。10 阶段后端把
 * 这个端点实现之后，这里不需要改一行代码就会自动变成真实的、按用户持久化的值——catch 块
 * 只是简单地不再被真正触发。
 *
 * 契约里没有 PATCH（不是"没实现"，是压根没有这个操作），所以本阶段没有对应的 mutation——
 * 个人/学校模式切换按钮跟着一起没有，等 10 阶段两者一起补上。
 */
import { useQuery } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetchJson } from "../http";
import { qk } from "./keys";

export type TenantSettings = components["schemas"]["TenantSettingsOut"];

const FALLBACK_SETTINGS: TenantSettings = { teacherMode: "personal" };

async function fetchTenantSettingsWithFallback(): Promise<TenantSettings> {
  try {
    return await apiFetchJson<TenantSettings>("/tenant/settings");
  } catch {
    // TODO(stage-10): 端点落地后，区分"确实是 501"和"真的网络失败"，后者可以考虑重试/报错
    // 而不是静默回落——现在两者都回落，因为 501 是唯一会发生的情况。
    return FALLBACK_SETTINGS;
  }
}

export function useTenantSettings() {
  return useQuery({
    queryKey: qk.tenantSettings(),
    queryFn: fetchTenantSettingsWithFallback,
  });
}

export function useTeacherMode(): { teacherMode: TenantSettings["teacherMode"]; isLoading: boolean } {
  const { data, isLoading } = useTenantSettings();
  return { teacherMode: data?.teacherMode ?? FALLBACK_SETTINGS.teacherMode, isLoading };
}
