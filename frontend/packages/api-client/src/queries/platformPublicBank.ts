/**
 * 平台公共题库查询层（docs/plan/14 Wave D · D1，docs/rebuild/14 §4.1；仅运营会话，业务池令牌服务端返回 404）：
 *   `useSchoolQuestionPool(query)`      → GET  /platform/school-questions             跨租户的校本共享池（待采纳）
 *   `useAdoptPublicQuestions()`         → POST /platform/public-questions/adopt        批量采纳（逐题结果）
 *   `usePublicQuestions(query)`         → GET  /platform/public-questions              公共题库（public | taken_down）
 *   `usePublicQuestion(id)`             → GET  /platform/public-questions/{id}         详情
 *   `useUpdatePublicQuestion()`         → PATCH /platform/public-questions/{id}        修正题干 / 选项 / 答案 / 解析 / 标签
 *   `useSchoolQuestionDetail(id)`       → GET  /platform/school-questions/{id}         待采纳池单题详情 + 来源追溯
 *   `useTakedownPublicQuestion()`       → POST /platform/public-questions/{id}/takedown   下架
 *   `useRepublishPublicQuestion()`      → POST /platform/public-questions/{id}/republish  重新上架
 *
 * 没有删除：公共题被试卷 / 作业引用（外键 RESTRICT），只能下架。所有写操作成功后整个 `["platform","public-bank"]` 前缀失效。
 */
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import type { components, operations } from "../generated/schema";
import { apiFetchJson, jsonRequest } from "../http";
import { qk } from "./keys";

type Schemas = components["schemas"];

export type SchoolPoolItem = Schemas["SchoolCandidateOut"];
export type SchoolPoolPage = Schemas["Page_SchoolCandidateOut_"];
export type SchoolPoolQuery = NonNullable<operations["listPlatformSchoolQuestions"]["parameters"]["query"]>;
export type AdoptRequest = Schemas["AdoptIn"];
export type AdoptResponse = Schemas["AdoptOut"];
export type AdoptItemResult = Schemas["AdoptResultOut"];
export type PublicQuestion = Schemas["PublicQuestionOut"];
export type PublicQuestionPage = Schemas["Page_PublicQuestionOut_"];
export type PublicQuestionsQuery = NonNullable<operations["listPublicQuestions"]["parameters"]["query"]>;
export type PublicQuestionDetail = Schemas["PublicQuestionDetailOut"];
export type SchoolPoolQuestionDetail = Schemas["SchoolCandidateDetailOut"];
export type QuestionTrace = Schemas["QuestionTraceOut"];
export type TraceStep = Schemas["TraceStepOut"];
export type TraceDetail = Schemas["TraceDetailOut"];
export type TraceReferences = Schemas["TraceReferencesOut"];
export type TracePaperRef = Schemas["TracePaperRefOut"];
export type TraceAssignmentRef = Schemas["TraceAssignmentRefOut"];
export type PublicQuestionPatch = Schemas["PublicQuestionPatchIn"];
export type PublicQuestionStatusResult = Schemas["PublicQuestionStatusOut"];

function withSearch(path: string, query: object): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== "") params.set(key, String(value));
  }
  const search = params.toString();
  return search ? `${path}?${search}` : path;
}

function questionPath(id: string): string {
  return `/platform/public-questions/${encodeURIComponent(id)}`;
}

export async function fetchSchoolQuestionPool(query: SchoolPoolQuery = {}): Promise<SchoolPoolPage> {
  return apiFetchJson<SchoolPoolPage>(withSearch("/platform/school-questions", query));
}

/** 逐题结果在响应里（adopted / already_adopted / failed + errorCode），整体请求本身不因单题失败而报错。 */
export async function adoptPublicQuestions(body: AdoptRequest): Promise<AdoptResponse> {
  return apiFetchJson<AdoptResponse>("/platform/public-questions/adopt", jsonRequest(body));
}

export async function fetchPublicQuestions(query: PublicQuestionsQuery = {}): Promise<PublicQuestionPage> {
  return apiFetchJson<PublicQuestionPage>(withSearch("/platform/public-questions", query));
}

export async function fetchPublicQuestion(id: string): Promise<PublicQuestionDetail> {
  return apiFetchJson<PublicQuestionDetail>(questionPath(id));
}

export async function fetchSchoolQuestionDetail(id: string): Promise<SchoolPoolQuestionDetail> {
  return apiFetchJson<SchoolPoolQuestionDetail>(`/platform/school-questions/${encodeURIComponent(id)}`);
}

export async function updatePublicQuestion(id: string, body: PublicQuestionPatch): Promise<PublicQuestionDetail> {
  return apiFetchJson<PublicQuestionDetail>(questionPath(id), jsonRequest(body, "PATCH"));
}

export async function takedownPublicQuestion(id: string): Promise<PublicQuestionStatusResult> {
  return apiFetchJson<PublicQuestionStatusResult>(`${questionPath(id)}/takedown`, { method: "POST" });
}

export async function republishPublicQuestion(id: string): Promise<PublicQuestionStatusResult> {
  return apiFetchJson<PublicQuestionStatusResult>(`${questionPath(id)}/republish`, { method: "POST" });
}

export function useSchoolQuestionPool(query: SchoolPoolQuery, enabled = true) {
  return useQuery({
    queryKey: qk.platformSchoolPool(query),
    queryFn: () => fetchSchoolQuestionPool(query),
    placeholderData: keepPreviousData,
    enabled,
  });
}

export function usePublicQuestions(query: PublicQuestionsQuery, enabled = true) {
  return useQuery({
    queryKey: qk.platformPublicQuestions(query),
    queryFn: () => fetchPublicQuestions(query),
    placeholderData: keepPreviousData,
    enabled,
  });
}

export function usePublicQuestion(id: string | null) {
  return useQuery({
    queryKey: qk.platformPublicQuestion(id ?? ""),
    queryFn: () => fetchPublicQuestion(id as string),
    enabled: id !== null,
  });
}

/** 与 `usePublicQuestion` 同一个钩子（含 `trace`），按 G1 约定的名字再导出一次。 */
export const usePublicQuestionDetail = usePublicQuestion;

export function useSchoolQuestionDetail(id: string | null) {
  return useQuery({
    queryKey: qk.platformSchoolPoolQuestion(id ?? ""),
    queryFn: () => fetchSchoolQuestionDetail(id as string),
    enabled: id !== null,
  });
}

function useInvalidatingMutation<TVariables, TResult>(mutationFn: (variables: TVariables) => Promise<TResult>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: qk.platformPublicBank() }),
  });
}

export function useAdoptPublicQuestions() {
  return useInvalidatingMutation(adoptPublicQuestions);
}

export function useUpdatePublicQuestion() {
  return useInvalidatingMutation(({ id, body }: { id: string; body: PublicQuestionPatch }) => updatePublicQuestion(id, body));
}

export function useTakedownPublicQuestion() {
  return useInvalidatingMutation(takedownPublicQuestion);
}

export function useRepublishPublicQuestion() {
  return useInvalidatingMutation(republishPublicQuestion);
}
