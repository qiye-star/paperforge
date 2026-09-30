/** 校管教师管理页的纯逻辑：标签、过滤与查询。 */
import type { SchoolInvitation, SchoolMember, SchoolMembersQuery } from "@jianti/api-client";

export const SCHOOL_MEMBERS_PAGE_SIZE = 20;

export type SchoolRoleFilter = "" | SchoolMember["role"];
export type SchoolStatusFilter = "" | SchoolMember["status"];

export interface SchoolMemberFilters {
  q: string;
  role: SchoolRoleFilter;
  status: SchoolStatusFilter;
}

export const EMPTY_SCHOOL_MEMBER_FILTERS: SchoolMemberFilters = { q: "", role: "", status: "" };

export function schoolRoleLabel(role: SchoolMember["role"] | SchoolInvitation["role"]): string {
  return role === "school_admin" ? "学校管理员" : "教师";
}

export function schoolMemberStatusLabel(status: SchoolMember["status"]): string {
  if (status === "disabled") return "已停用";
  if (status === "invited") return "待接受邀请";
  return "正常";
}

export function invitationStatusLabel(status: SchoolInvitation["status"]): string {
  if (status === "accepted") return "已接受";
  if (status === "revoked") return "已撤销";
  if (status === "expired") return "已过期";
  return "待接受";
}

export function schoolMembersQuery(filters: SchoolMemberFilters, page: number): SchoolMembersQuery {
  return {
    page,
    pageSize: SCHOOL_MEMBERS_PAGE_SIZE,
    q: filters.q || undefined,
    role: filters.role || undefined,
    status: filters.status || undefined,
  };
}

export function classChipLabel(cls: SchoolMember["classes"][number]): string {
  return `${cls.name}${cls.isHead ? " · 班主任" : cls.role === "assistant" ? " · 协助" : ""}`;
}
