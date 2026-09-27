export { qk } from "./keys";
export { useTenantSettings, useTeacherMode, type TenantSettings } from "./tenantSettings";
export {
  SseWithPollingFallback,
  type EventSourceLike,
  type EventSourceFactory,
  type SseWithPollingFallbackOptions,
} from "./sse";
export { useSseWithPollingFallback } from "./useSseWithPollingFallback";
export {
  createFetchEventSource,
  type FetchEventSourceFetch,
  type FetchEventSourceOptions,
} from "./fetchEventSource";
export {
  resolveActiveRole,
  useActiveTenantRole,
  useShellSession,
  type ShellSessionResult,
  type ShellSessionTenant,
} from "./useShellSession";
export { createQueryClient, QueryClientProvider } from "./queryClient";
// docs/plan/10 §2.2：上传/审核工作台用到的具体资源查询模块。
export * from "./documents";
export * from "./documentEvents";
export * from "./queue";
export * from "./files";
export * from "./models";
export * from "./answerImports";
export * from "./tags";
// docs/rebuild/10d §三：共用材料的写路径。
export * from "./materials";
// docs/rebuild/10e §三：待绑定图片的绑定 / 忽略 / 撤销。
export * from "./looseImages";
// docs/rebuild/10c：模型用量。
export * from "./usage";
