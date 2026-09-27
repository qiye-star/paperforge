/**
 * 试卷读写查询层（docs/rebuild/12 Task 9，契约 §4.1/4.2）：
 *
 *   `fetchPaperLibrary()`/`usePaperLibrary()`     → GET  /paper-library            试卷库（文件夹树 + 摘要）
 *   `fetchPaper(id)`/`usePaper(id | null)`        → GET  /papers/{id}              打开试卷（`enabled: !!id`）
 *   `createPaper(body)`                           → POST /papers                   新建（保存到卷库）
 *   `savePaper(id, body)`                         → PUT  /papers/{id}              整体替换
 *   `updatePaperMeta(id, patch)`                  → PATCH /papers/{id}             改名 / 移动（`folderId` 缺省=不动，显式 `null`=移到根）
 *   `deletePaper(id)`                             → DELETE /papers/{id}            204；已布置 → 409 `paper_assigned`
 *   `copyPaper(id)`                                → POST /papers/{id}/copy         复制一份（R23）
 *   `smartFillPaper(body)`                        → POST /papers/smart-fill        智能补齐（无状态，R16）
 *   `fetchPaperPrintData(id, variant)`/`usePaperPrintData(id, variant)`
 *                                                  → GET  /papers/{id}/print-data   打印数据（R12）
 *
 * `usePaperPrintData` 用 `staleTime: 0`/`gcTime: 0`——题图预签名 URL 只有 600 秒有效期
 * （`PRINT_PRESIGN_TTL_SECONDS`），每次打开打印页都必须重新签名，不能复用旧缓存。
 *
 * 写 hook（`useCreatePaper`/`useSavePaper`/`useUpdatePaperMeta`/`useDeletePaper`/`useCopyPaper`）
 * 成功后都调用导出的 `invalidatePapers`：失效字面量前缀 `["papers"]`（`qk.paperLibrary()`/
 * `qk.paper(id)` 的公共前缀）+ `["bank"]`（题库总览顶部统计含试卷数，见 `bank.ts`）——这就是
 * `MIGRATION_CHECKLIST.md` 里旧 `PaperLibrary.tsx` 5 处 `router.refresh()` 的替代。
 *
 * 类型一律从生成的 `components["schemas"]`/`operations` 取（frontend/CLAUDE.md 硬规则），不手抄。
 */
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";

import type { components } from "../generated/schema";
import { apiFetch, apiFetchJson, jsonRequest } from "../http";
import { invalidateBank } from "./bank";
import { qk } from "./keys";

type Schemas = components["schemas"];

export type PaperLibrary = Schemas["PaperLibraryOut"];
export type PaperSummary = Schemas["PaperSummaryOut"];
export type Paper = Schemas["PaperOut"];
export type PaperCreateRequest = Schemas["PaperCreateIn"];
export type PaperWriteRequest = Schemas["PaperWriteIn"];
export type PaperMetaRequest = Schemas["PaperMetaIn"];
export type SmartFillRequest = Schemas["SmartFillIn"];
export type SmartFillResult = Schemas["SmartFillOut"];
export type PaperPrintData = Schemas["PaperPrintDataOut"];
export type PrintVariant = Schemas["PrintVariant"];

function paperPath(paperId: string): string {
  return `/papers/${encodeURIComponent(paperId)}`;
}

export async function fetchPaperLibrary(): Promise<PaperLibrary> {
  return apiFetchJson<PaperLibrary>("/paper-library");
}

export async function fetchPaper(paperId: string): Promise<Paper> {
  return apiFetchJson<Paper>(paperPath(paperId));
}

/** 新建试卷（保存到卷库）。条目须是题库卡片，否则 422 `paper_question_unavailable`（R8）。 */
export async function createPaper(body: PaperCreateRequest): Promise<Paper> {
  return apiFetchJson<Paper>("/papers", jsonRequest(body, "POST"));
}

/** 整体替换（PUT）；同一份卷两处同时保存 = 后写覆盖，不做乐观锁（R20）。 */
export async function savePaper(paperId: string, body: PaperWriteRequest): Promise<Paper> {
  return apiFetchJson<Paper>(paperPath(paperId), jsonRequest(body, "PUT"));
}

/** 改名 / 移动。`patch.folderId` 显式 `null` = 移到根；缺省（不传这个键）= 不动。 */
export async function updatePaperMeta(paperId: string, patch: PaperMetaRequest): Promise<PaperSummary> {
  return apiFetchJson<PaperSummary>(paperPath(paperId), jsonRequest(patch, "PATCH"));
}

/** 删除（204）；被作业引用 → 409 `paper_assigned`。 */
export async function deletePaper(paperId: string): Promise<void> {
  await apiFetch(paperPath(paperId), { method: "DELETE" });
}

/** 复制一份（标题加「（副本）」，同文件夹，条目原样复制不做可用性校验，R23）。 */
export async function copyPaper(paperId: string): Promise<PaperSummary> {
  return apiFetchJson<PaperSummary>(`${paperPath(paperId)}/copy`, { method: "POST" });
}

/** 智能补齐到目标分值（无状态：收当前草稿，返回建议补进的题与差额，R16）。 */
export async function smartFillPaper(body: SmartFillRequest): Promise<SmartFillResult> {
  return apiFetchJson<SmartFillResult>("/papers/smart-fill", jsonRequest(body, "POST"));
}

/** `variant` 默认 `student`；这里显式带上，避免调用方漏传时静默拿到不是想要的那份。 */
export async function fetchPaperPrintData(paperId: string, variant: PrintVariant): Promise<PaperPrintData> {
  return apiFetchJson<PaperPrintData>(`${paperPath(paperId)}/print-data?variant=${variant}`);
}

export function usePaperLibrary() {
  return useQuery({ queryKey: qk.paperLibrary(), queryFn: fetchPaperLibrary });
}

/**
 * `options.refetchOnMount`：组卷工作台传 `"always"`——它要拿挂载之后重取的那份建草稿，不能用缓存里可能已经过时的
 * 旧数据（docs/rebuild/12 终审 M-3）。缺省沿用全局默认（数据过期才重取）。
 */
export function usePaper(paperId: string | null, options: { refetchOnMount?: boolean | "always" } = {}) {
  return useQuery({
    queryKey: qk.paper(paperId ?? ""),
    queryFn: () => fetchPaper(paperId as string),
    enabled: Boolean(paperId),
    ...(options.refetchOnMount === undefined ? {} : { refetchOnMount: options.refetchOnMount }),
  });
}

/** 打印页每次打开都重新签名（题图预签名 URL 只有 600 秒有效期）——不复用缓存。 */
export function usePaperPrintData(paperId: string, variant: PrintVariant) {
  return useQuery({
    queryKey: qk.paperPrintData(paperId, variant),
    queryFn: () => fetchPaperPrintData(paperId, variant),
    staleTime: 0,
    gcTime: 0,
  });
}

/**
 * 试卷库写操作共用的失效目标：字面量前缀 `["papers"]`（涵盖 `qk.paperLibrary()` 与
 * `qk.paper(id)`）+ `["bank"]`（题库总览顶部统计含试卷数）。导出成纯函数是为了能用真
 * `QueryClient` + `vi.spyOn` 独立单测（照 `bank.ts::invalidateBank`/`questionBulk.ts` 的既有取舍）。
 */
export function invalidatePapers(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: ["papers"] });
  invalidateBank(queryClient);
}

export function useCreatePaper() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: PaperCreateRequest) => createPaper(body),
    onSuccess: () => invalidatePapers(queryClient),
  });
}

export function useSavePaper() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { paperId: string; body: PaperWriteRequest }) => savePaper(input.paperId, input.body),
    onSuccess: () => invalidatePapers(queryClient),
  });
}

export function useUpdatePaperMeta() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { paperId: string; patch: PaperMetaRequest }) =>
      updatePaperMeta(input.paperId, input.patch),
    onSuccess: () => invalidatePapers(queryClient),
  });
}

export function useDeletePaper() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (paperId: string) => deletePaper(paperId),
    onSuccess: () => invalidatePapers(queryClient),
  });
}

export function useCopyPaper() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (paperId: string) => copyPaper(paperId),
    onSuccess: () => invalidatePapers(queryClient),
  });
}
