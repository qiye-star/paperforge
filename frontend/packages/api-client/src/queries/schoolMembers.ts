/**
 * 校管的教师管理查询层（docs/rebuild/14 §3.1，计划 Wave C / FC1）：
 *
 *   `useSchoolMembers(query)`       → GET    /school/members                    分页 + role/status/q
 *   `useSchoolInvitations(query)`   → GET    /school/invitations                status 缺省 pending
 *   `useCreateSchoolInvitation()`   → POST   /school/invitations                201，**一次性**返回初始密码
 *   `useRevokeSchoolInvitation()`   → DELETE /school/invitations/{id}           204
 *   `useDisable/EnableSchoolMember` → POST   /school/members/{userId}/{disable|enable}
 *
 * 写操作失效字面量前缀 `["school","members"]` 与 `["school","invitations"]`。
 * **创建邀请的响应含一次性初始密码**：mutation `gcTime: 0`，不进任何缓存，组件自己在关闭时清掉局部状态。
 */
import { keepPreviousData, useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";

import type { components, operations } from "../generated/schema";
import { apiFetch, apiFetchJson, jsonRequest } from "../http";
import { qk } from "./keys";
import { platformQueryString } from "./platformTenants";

type Schemas = components["schemas"];

export type SchoolMember = Schemas["SchoolMemberOut"];
export type SchoolMemberPage = Schemas["Page_SchoolMemberOut_"];
export type SchoolMemberClass = Schemas["MemberClassOut"];
export type SchoolMemberStatusResult = Schemas["SchoolMemberStatusOut"];
export type SchoolInvitation = Schemas["SchoolInvitationOut"];
export type SchoolInvitationPage = Schemas["Page_SchoolInvitationOut_"];
export type SchoolInvitationCreateRequest = Schemas["InvitationCreateIn"];
export type SchoolInvitationCreated = Schemas["InvitationCreatedOut"];
export type SchoolMembersQuery = NonNullable<operations["listSchoolMembers"]["parameters"]["query"]>;
export type SchoolInvitationsQuery = NonNullable<operations["listSchoolInvitations"]["parameters"]["query"]>;

function memberPath(userId: string, action: "disable" | "enable"): string {
  return `/school/members/${encodeURIComponent(userId)}/${action}`;
}

export async function fetchSchoolMembers(query: SchoolMembersQuery = {}): Promise<SchoolMemberPage> {
  const search = platformQueryString(query);
  return apiFetchJson<SchoolMemberPage>(search ? `/school/members?${search}` : "/school/members");
}

export async function fetchSchoolInvitations(query: SchoolInvitationsQuery = {}): Promise<SchoolInvitationPage> {
  const search = platformQueryString(query);
  return apiFetchJson<SchoolInvitationPage>(search ? `/school/invitations?${search}` : "/school/invitations");
}

/** 201；`initialPassword` 只在这一次响应里出现（账号已存在时为 null）。 */
export async function createSchoolInvitation(body: SchoolInvitationCreateRequest): Promise<SchoolInvitationCreated> {
  return apiFetchJson<SchoolInvitationCreated>("/school/invitations", jsonRequest(body, "POST"));
}

export async function revokeSchoolInvitation(invitationId: string): Promise<void> {
  await apiFetch(`/school/invitations/${encodeURIComponent(invitationId)}`, { method: "DELETE" });
}

export async function disableSchoolMember(userId: string): Promise<SchoolMemberStatusResult> {
  return apiFetchJson<SchoolMemberStatusResult>(memberPath(userId, "disable"), { method: "POST" });
}

export async function enableSchoolMember(userId: string): Promise<SchoolMemberStatusResult> {
  return apiFetchJson<SchoolMemberStatusResult>(memberPath(userId, "enable"), { method: "POST" });
}

export function invalidateSchoolMembers(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: ["school", "members"] });
  void queryClient.invalidateQueries({ queryKey: ["school", "invitations"] });
  void queryClient.invalidateQueries({ queryKey: ["school", "people"] });
}

export function useSchoolMembers(query: SchoolMembersQuery) {
  return useQuery({
    queryKey: qk.schoolMembers(query),
    queryFn: () => fetchSchoolMembers(query),
    placeholderData: keepPreviousData,
  });
}

export function useSchoolInvitations(query: SchoolInvitationsQuery) {
  return useQuery({
    queryKey: qk.schoolInvitations(query),
    queryFn: () => fetchSchoolInvitations(query),
    placeholderData: keepPreviousData,
  });
}

export function useCreateSchoolInvitation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: SchoolInvitationCreateRequest) => createSchoolInvitation(body),
    // 结果里有一次性初始密码：不在 MutationCache 里多留一刻。
    gcTime: 0,
    onSuccess: () => invalidateSchoolMembers(queryClient),
  });
}

export function useRevokeSchoolInvitation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (invitationId: string) => revokeSchoolInvitation(invitationId),
    onSuccess: () => invalidateSchoolMembers(queryClient),
  });
}

export function useDisableSchoolMember() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (userId: string) => disableSchoolMember(userId),
    onSuccess: () => invalidateSchoolMembers(queryClient),
  });
}

export function useEnableSchoolMember() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (userId: string) => enableSchoolMember(userId),
    onSuccess: () => invalidateSchoolMembers(queryClient),
  });
}
