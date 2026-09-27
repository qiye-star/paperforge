/**
 * 题库总览查询层（docs/rebuild/11 §4.1，R4/R5）：
 *
 *   `useBankOverview(filters)`     → GET /bank/overview   一页卡片 + 统计（全租户）+ 标签/来源/文件夹计数/分面
 *                                    （都按当前教学范围，R5）+ 教师档案
 *   `fetchApprovedQuestions(ids)`  → GET /questions/approved  组卷选题用的题库卡片（不给 ids 是全量 ≤ 2000，
 *                                    给了 ids 按 ids 顺序、组内非主版本换成主版本去重，R22）
 *   `useUpdateTeacherProfile()`    → PUT /bank/profile     保存教师档案（地区/教材版本/任教年级，租户级，R2）
 *
 * `/bank/overview` 是复合端点但只接受固定的类型化筛选参数（`BankFilters`，R4），不是万能查询；
 * `qk.bankOverview(filters)` 把这组筛选原样当 query key 的一部分，筛选变了就是不同的缓存条目，
 * 检索防抖 + `AbortController` 因此天然工作（`fetchBankOverview` 接收 `signal` 直接透传给
 * `apiFetchJson`，取消的请求不重试见 `http.ts`）。
 *
 * 三个新写端点（文件夹、批量移动/删除、见 `questionFolders.ts`/`questionBulk.ts`）与
 * `useUpdateTeacherProfile` 都只有「重取整个总览」这一种失效方式（分面/计数是服务端算好的，
 * 前端不做乐观缓存修补——旧 `QuestionBank.tsx` 45 个 `useState` 的手写缓存修补是明确要消灭的
 * 技术债，`apps/teacher/CLAUDE.md`），所以都失效字面量前缀 `["bank"]`（`qk.bankOverview(filters)`
 * 的第一段），此处导出 `invalidateBank` 供同目录几个模块共用，避免各自重复这个前缀。
 *
 * 类型一律从生成的 `components`/`operations` 取（frontend/CLAUDE.md 硬规则），不手抄。
 */
import { keepPreviousData, useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";

import type { components, operations } from "../generated/schema";
import { apiFetchJson, jsonRequest } from "../http";
import { qk } from "./keys";

type Schemas = components["schemas"];

export type BankOverview = Schemas["BankOverviewOut"];
export type BankQuestion = Schemas["BankQuestionOut"];
export type BankStats = Schemas["BankStatsOut"];
export type BankFacets = Schemas["BankFacetsOut"];
export type BankProfile = Schemas["BankProfileOut"];
export type BankProfileUpdateRequest = Schemas["BankProfileUpdateRequest"];

/** `GET /bank/overview` 的查询参数——固定、类型化，不是万能筛选（R4）。 */
export type BankFilters = NonNullable<operations["getBankOverview"]["parameters"]["query"]>;

function bankOverviewQueryString(filters: BankFilters): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined && value !== null && value !== "") params.set(key, String(value));
  }
  const search = params.toString();
  return search ? `?${search}` : "";
}

/** `signal` 直接透传：检索防抖换新筛选时取消上一次请求，`http.ts` 认得出这不是网络故障、不重试。 */
export async function fetchBankOverview(filters: BankFilters, signal?: AbortSignal): Promise<BankOverview> {
  return apiFetchJson<BankOverview>(`/bank/overview${bankOverviewQueryString(filters)}`, { signal });
}

/** 不给 `ids`（或空数组）→ 全量卡片（≤ 2000）；给了 → 按 `ids` 顺序，组内非主版本已由服务端换成主版本（R22）。 */
export async function fetchApprovedQuestions(ids?: readonly string[]): Promise<BankQuestion[]> {
  const params = new URLSearchParams();
  for (const id of ids ?? []) params.append("ids", id);
  const search = params.toString();
  return apiFetchJson<BankQuestion[]>(`/questions/approved${search ? `?${search}` : ""}`);
}

/** `PUT /bank/profile`——整份覆盖（地区/教材版本/任教年级）。 */
export async function updateTeacherProfile(body: BankProfileUpdateRequest): Promise<BankProfile> {
  return apiFetchJson<BankProfile>("/bank/profile", jsonRequest(body, "PUT"));
}

export function useBankOverview(filters: BankFilters) {
  return useQuery({
    queryKey: qk.bankOverview(filters),
    queryFn: ({ signal }) => fetchBankOverview(filters, signal),
    placeholderData: keepPreviousData,
  });
}

/**
 * 题库总览没有单独的分资源失效粒度——文件夹、批量移动/删除、变式采用（后续任务）都改动它，
 * 一律重取整个 `["bank"]` 前缀（`qk.bankOverview(filters)` 的公共前缀）。导出给
 * `questionFolders.ts`/`questionBulk.ts`/`questionMerge.ts` 共用，不各自重复这个字面量。
 */
export function invalidateBank(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: ["bank"] });
}

export function useUpdateTeacherProfile() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: BankProfileUpdateRequest) => updateTeacherProfile(body),
    onSuccess: () => invalidateBank(queryClient),
  });
}
