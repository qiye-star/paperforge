/** 租户管理页的纯逻辑：标签、状态呈现、恢复窗口、金额与登录链接（无 React、无取数）。 */
import type { PlatformTenant } from "@jianti/api-client";

/** 软删除后的恢复窗口（天）；超过后 `jianti-admin purge-tenants` 才会真删（计划 R1）。 */
export const RESTORE_WINDOW_DAYS = 90;

const DAY_MS = 24 * 60 * 60 * 1000;

export type TenantStatusFilter = "" | "active" | "disabled";
export type TenantKindFilter = "" | "school" | "personal";

export interface TenantFilters {
  q: string;
  status: TenantStatusFilter;
  kind: TenantKindFilter;
  includeDeleted: boolean;
}

export const EMPTY_FILTERS: TenantFilters = { q: "", status: "", kind: "", includeDeleted: false };

export function kindLabel(kind: string): string {
  if (kind === "school") return "学校";
  if (kind === "personal") return "个人";
  return kind;
}

export type StatusTone = "green" | "orange" | "gray";

/** 已删除 → 灰；已停用 → 琥珀（不是红：红只表示需要人处理，09b 决策 46）；启用中 → 主色。 */
export function statusView(tenant: Pick<PlatformTenant, "status" | "deletedAt">): { label: string; tone: StatusTone } {
  if (tenant.deletedAt) return { label: "已删除", tone: "gray" };
  if (tenant.status === "disabled") return { label: "已停用", tone: "orange" };
  return { label: "启用中", tone: "green" };
}

/** 还剩几天可以恢复（向上取整，最小 0）；没被删除返回 null。 */
export function restoreDaysLeft(deletedAt: string | null, now: Date = new Date()): number | null {
  if (!deletedAt) return null;
  const deadline = new Date(deletedAt).getTime() + RESTORE_WINDOW_DAYS * DAY_MS;
  return Math.max(0, Math.ceil((deadline - now.getTime()) / DAY_MS));
}

export function canRestore(tenant: Pick<PlatformTenant, "deletedAt">, now: Date = new Date()): boolean {
  const left = restoreDaysLeft(tenant.deletedAt, now);
  return left !== null && left > 0;
}

/** 本月已定价成本；没有任何已定价用量时后端给 null，显示破折号而不是 0。 */
export function formatCost(value: string | null | undefined): string {
  if (value === null || value === undefined) return "—";
  const amount = Number(value);
  return Number.isFinite(amount) ? `¥${amount.toFixed(2)}` : "—";
}

export function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString("zh-CN");
}

/** 新租户初始管理员的登录入口：学校 → 管理后台登录页；个人 → 教师端首页。 */
export function loginLink(kind: string, origin: string): string {
  return kind === "school" ? `${origin}/admin/login` : `${origin}/`;
}

/** 软删除确认：输入必须与租户名称逐字一致（不 trim，避免误放行）。 */
export function nameConfirmed(typed: string, tenantName: string): boolean {
  return tenantName !== "" && typed === tenantName;
}

export const TENANTS_PAGE_SIZE = 20;

/** 把界面过滤状态翻成接口查询（空值不带）。 */
export function tenantsQuery(filters: TenantFilters, page: number) {
  return {
    page,
    pageSize: TENANTS_PAGE_SIZE,
    q: filters.q || undefined,
    status: filters.status || undefined,
    kind: filters.kind || undefined,
    includeDeleted: filters.includeDeleted,
  };
}
