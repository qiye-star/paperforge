/**
 * 校本题库查询层（docs/plan/14 Wave C · C3，docs/rebuild/14 §3.3，仅学校管理员会话可用；教师访问服务端返回 404）：
 *   `useSchoolQuestions(query)`        → GET  /school/questions           校本库列表（按教师 / 关键词 / 学科 / 学段筛选，分页）
 *   `useSchoolQuestion(id)`            → GET  /school/questions/{id}      详情（题干、选项、答案、解析、题图）
 *   `useTakedownSchoolQuestions()`     → POST /school/questions/takedown  批量下架（改回私有，不删除；可带原因）
 *   `useSchoolContributions()`         → GET  /school/contributions       每位教师的共享量 / 入库量
 *
 * 类型一律取自生成的契约。下架成功后整个 `["school","bank"]` 前缀失效（列表、详情、贡献量同步刷新）。
 */
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import type { components, operations } from "../generated/schema";
import { apiFetchJson, jsonRequest } from "../http";
import { qk } from "./keys";

type Schemas = components["schemas"];

export type SchoolQuestion = Schemas["SchoolQuestionOut"];
export type SchoolQuestionPage = Schemas["Page_SchoolQuestionOut_"];
export type SchoolQuestionDetail = Schemas["SchoolQuestionDetailOut"];
export type QuestionTrace = Schemas["QuestionTraceOut"];
export type QuestionTraceStep = Schemas["TraceStepOut"];
export type QuestionTraceDetail = Schemas["TraceDetailOut"];
export type QuestionTraceReferences = Schemas["TraceReferencesOut"];
export type SchoolQuestionsQuery = NonNullable<operations["listSchoolQuestions"]["parameters"]["query"]>;
export type TakedownRequest = Schemas["TakedownIn"];
export type TakedownResult = Schemas["TakedownOut"];
export type SchoolContribution = Schemas["ContributionOut"];
export type SchoolContributions = Schemas["ContributionsOut"];

function toSearch(query: object): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== "") params.set(key, String(value));
  }
  return params.toString();
}

export async function fetchSchoolQuestions(query: SchoolQuestionsQuery = {}): Promise<SchoolQuestionPage> {
  const search = toSearch(query);
  return apiFetchJson<SchoolQuestionPage>(search ? `/school/questions?${search}` : "/school/questions");
}

export async function fetchSchoolQuestion(id: string): Promise<SchoolQuestionDetail> {
  return apiFetchJson<SchoolQuestionDetail>(`/school/questions/${encodeURIComponent(id)}`);
}

/** POST（不是 DELETE）：下架只把可见性改回私有，题目本身不删。 */
export async function takedownSchoolQuestions(body: TakedownRequest): Promise<TakedownResult> {
  return apiFetchJson<TakedownResult>("/school/questions/takedown", jsonRequest(body));
}

export async function fetchSchoolContributions(): Promise<SchoolContributions> {
  return apiFetchJson<SchoolContributions>("/school/contributions");
}

export function useSchoolQuestions(query: SchoolQuestionsQuery) {
  return useQuery({
    queryKey: qk.schoolQuestions(query),
    queryFn: () => fetchSchoolQuestions(query),
    placeholderData: keepPreviousData,
  });
}

export function useSchoolQuestion(id: string | null) {
  return useQuery({
    queryKey: qk.schoolQuestion(id ?? ""),
    queryFn: () => fetchSchoolQuestion(id as string),
    enabled: id !== null,
  });
}

export function useSchoolContributions() {
  return useQuery({ queryKey: qk.schoolContributions(), queryFn: fetchSchoolContributions });
}

export function useTakedownSchoolQuestions() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: takedownSchoolQuestions,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: qk.schoolBank() }),
  });
}
