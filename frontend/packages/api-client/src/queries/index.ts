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
// docs/rebuild/10f §4.5：同一道题合并显示——「不是同一道题 / 拆开」「设为主版本」。
export * from "./questionMerge";
// docs/rebuild/11 §4.1：题库总览、教师档案、组卷选题全量读。
export * from "./bank";
// docs/rebuild/11 §4.1：题库文件夹的写路径。
export * from "./questionFolders";
// docs/rebuild/11 §4.1：题库批量移动 / 删除（R19）。
export * from "./questionBulk";
// 14 D4：共享到校本库 / 取消共享。
export * from "./questionVisibility";
// docs/rebuild/11 §4.1/§4.3（Task 11b）：变式生成、按运行/幂等键查询、采用与放弃。
export * from "./variations";
// docs/rebuild/12 §4.1（Task 9）：试卷读写、卷库文件夹、我的模板。
export * from "./papers";
export * from "./paperFolders";
export * from "./paperTemplates";
// 阶段 14 D3：组卷预设版本（租户只读）。
export * from "./paperPresets";
// docs/rebuild/13 §4.1（Task 9）：班级、作业、批改、学生作答、错题、练习。
export * from "./classes";
export * from "./assignments";
export * from "./grading";
export * from "./studentAssignments";
export * from "./mistakes";
export * from "./practice";
// 13 追加需求：评语模板（批改台一键插入的常用评语）。
export * from "./commentTemplates";
// 09c §7.9：题库就地编辑取一道题的完整字段。
export * from "./questions";
// 14-FB4：运营端系统健康。
export * from "./platformHealth";
// 14 Wave B（FB1）：平台运营的租户与用户管理。
export * from "./platformTenants";
export * from "./platformUsers";
// docs/plan/14 Wave B（FB3）：运营配额与账单。
export * from "./platformBilling";
// 14-FB2：运营端模型池。
export * from "./platformModels";
// 14 Wave C（FC1）：校管教师管理、审计日志、校管概览。
export * from "./schoolMembers";
export * from "./audit";
export * from "./schoolOverview";
// 14-FC2：名册 CSV 导入（multipart）与班级任教教师（校管）。
export * from "./rosterImport";
export * from "./schoolClassTeachers";
// 14 Wave C（FC3）：校本题库与学校报表。
export * from "./schoolBank";
export * from "./schoolReports";
// 14 Wave D（FD1）：运营内容——公共题库、标签目录（运营 + 校管）、组卷预设版本管理。
export * from "./platformPublicBank";
export * from "./tagCatalog";
export * from "./platformPaperPresets";
// 14-G2：校管人员关系与重置密码。
export * from "./schoolPeople";
export * from "./schoolPassword";
export * from "./schoolStudentEmail";
// 14 G1：运营端租户人员关系与重置密码。
export * from "./platformPeople";
export * from "./userPassword";
// 登录用户修改自己的密码（需当前密码）。
export * from "./changePassword";
