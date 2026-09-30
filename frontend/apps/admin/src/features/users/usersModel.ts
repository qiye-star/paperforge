/** 用户管理页的纯逻辑：标签与过滤类型。 */
import type { PlatformUser, PlatformUserMembership, PlatformUsersQuery } from "@jianti/api-client";

export type PoolFilter = "" | PlatformUser["pool"];
export type UserStatusFilter = "" | PlatformUser["status"];

export function poolLabel(pool: PlatformUser["pool"]): string {
  return pool === "ops" ? "运营池" : "业务池";
}

export function membershipRoleLabel(role: PlatformUserMembership["role"]): string {
  if (role === "school_admin") return "学校管理员";
  if (role === "teacher") return "教师";
  if (role === "student") return "学生";
  return role;
}

export function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString("zh-CN");
}

export const USERS_PAGE_SIZE = 20;

export interface UserFilters {
  q: string;
  tenantId: string;
  pool: PoolFilter;
  status: UserStatusFilter;
}

export const EMPTY_USER_FILTERS: UserFilters = { q: "", tenantId: "", pool: "", status: "" };

export function usersQuery(filters: UserFilters, page: number): PlatformUsersQuery {
  return {
    page,
    pageSize: USERS_PAGE_SIZE,
    q: filters.q || undefined,
    tenantId: filters.tenantId || undefined,
    pool: filters.pool || undefined,
    status: filters.status || undefined,
  };
}
