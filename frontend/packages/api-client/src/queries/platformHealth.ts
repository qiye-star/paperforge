/**
 * 运营端系统健康查询层（docs/rebuild/14 §2.5，14-FB4）：
 *   `usePlatformHealth()` → GET /platform/health  各项检查一次拿全（数据库/Redis/存储/队列/失败任务/磁盘/模型）
 *
 * 每 30 秒自动刷新，标签页在后台时暂停（`refetchIntervalInBackground: false`）；页面另有手动刷新按钮。
 * 不重试：端点自身失败时页面要立刻给出「重试」入口，而不是在骨架屏上等三次退避。
 */
import { useQuery } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetchJson } from "../http";
import { qk } from "./keys";

type Schemas = components["schemas"];

export type PlatformHealth = Schemas["PlatformHealthOut"];
export type HealthStatus = PlatformHealth["status"];
export type HealthCheck = Schemas["HealthCheckOut"];
export type ModelsHealthCheck = Schemas["ModelsHealthOut"];
export type ModelHealthItem = Schemas["ModelHealthItemOut"];

export const PLATFORM_HEALTH_REFETCH_MS = 30_000;

export async function fetchPlatformHealth(): Promise<PlatformHealth> {
  return apiFetchJson<PlatformHealth>("/platform/health");
}

export function platformHealthQueryOptions() {
  return {
    queryKey: qk.platformHealth(),
    queryFn: fetchPlatformHealth,
    refetchInterval: PLATFORM_HEALTH_REFETCH_MS,
    refetchIntervalInBackground: false,
    retry: false,
    staleTime: 0,
  } as const;
}

export function usePlatformHealth() {
  return useQuery(platformHealthQueryOptions());
}
