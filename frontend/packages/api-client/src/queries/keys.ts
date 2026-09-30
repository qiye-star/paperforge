/**
 * TanStack Query 的 query-key 工厂，三个 app 共用（docs/rebuild/09 第四节）。
 *
 * 这是取代旧系统 19 处 `router.refresh()`/`window.location.reload()` 的机制——
 * 具体哪个旧调用点该失效哪个 key，见同目录下的 `MIGRATION_CHECKLIST.md`。
 *
 * 大部分资源相关的 key（`documents`/`bankOverview`/`paper` 等）本阶段只是定义，还没有
 * 对应的 `useQuery`/`useMutation`——那些资源的业务页面是 10~12 阶段的范围，届时对着这份
 * 工厂写查询，不要另起一套 key 命名。`tenantSettings` 是本阶段唯一真正被使用的 key
 * （见 `tenantSettings.ts`）。
 */
import type { components } from "../generated/schema";

type CommentTemplateKind = components["schemas"]["CommentTemplateKind"];

export const qk = {
  documents: () => ["documents"] as const,
  document: (id: string) => ["documents", id] as const,
  documentReview: (id: string) => ["documents", id, "review"] as const,
  queue: () => ["queue"] as const,
  bankOverview: (filters: Record<string, unknown>) => ["bank", "overview", filters] as const,
  question: (id: string) => ["questions", id] as const,
  paperLibrary: () => ["papers", "library"] as const,
  paper: (id: string) => ["papers", id] as const,
  tenantSettings: () => ["tenant", "settings"] as const,
  // docs/plan/10 §2.2：追加式新增（不改动上面的既有键）。
  // documentProgress 在 docs/rebuild/09 的示例代码里被引用过，但此前工厂里没有这一项。
  documentProgress: (id: string) => ["documents", id, "progress"] as const,
  modelProfiles: () => ["models", "profiles"] as const,
  answerImport: (documentId: string, importId: string) =>
    ["documents", documentId, "answer-imports", importId] as const,
  // docs/plan/10 §3.6：审核台标签目录的「本租户已有标签」那一侧（GET /tags）。
  tags: () => ["tags"] as const,
  // docs/rebuild/10c：模型配置与用量。`usage()` 是用量三组 key 的公共前缀，改配置后整体失效。
  modelPresets: () => ["models", "presets"] as const,
  usage: () => ["usage"] as const,
  usageSummary: (month: string) => ["usage", "summary", month] as const,
  usageRecords: (query: Record<string, unknown>) => ["usage", "records", query] as const,
  usageQuota: () => ["usage", "quota"] as const,
  // docs/rebuild/10f §4.5：题目列表 / 详情的公共前缀（`question(id)` 在它下面）——合并状态一变，题库卡片与各题详情一并失效。
  questions: () => ["questions"] as const,
  // docs/rebuild/11 §4.1（Task 11b）：变式运行——按 runId 直查，与按幂等键查（生成期间轮询，Task 16）分开建 key。
  variationRun: (id: string) => ["variation-runs", id] as const,
  variationRunByKey: (key: string) => ["variation-runs", "by-key", key] as const,
  // docs/rebuild/12 §4.1（Task 9）：打印数据每次打开都重新签名（staleTime/gcTime 0），单独按
  // variant 建 key，避免学生卷/解析卷互相顶掉对方的缓存条目。
  paperPrintData: (id: string, variant: "student" | "answers") => ["papers", id, "print", variant] as const,
  // 我的模板按当前试卷的学科/学段过滤（R22）。
  paperTemplates: (subject: string, stage: string) => ["paper-templates", subject, stage] as const,
  // 阶段 14 D3：组卷预设的全部可用版本（租户只读）。
  paperPresets: () => ["paper-presets"] as const,
  // docs/rebuild/13 §4.1（Task 9）：班级、作业、批改、学生作答、错题、练习——追加式新增。
  // `classId`/`includeMastered` 等可选过滤参与 key，是为了不同过滤值各自独立缓存（同
  // `paperPrintData` 按 `variant` 分 key 的取舍）；失效时按不含这些尾部参数的前缀数组
  // 做部分匹配（`invalidateQueries` 默认 `exact: false`），一次失效覆盖全部过滤值。
  classes: () => ["classes"] as const,
  // 终审 C-I1：班级列表按 `includeArchived` 分条目缓存（原来两个取值共用 `classes()` 一个条目，
  // 30 秒 staleTime 内切换「显示已归档」会看到另一份列表）。仍在 `["classes"]` 前缀下，写操作的前缀失效照样命中。
  classesList: (includeArchived: boolean) => ["classes", "list", { includeArchived }] as const,
  class: (id: string) => ["classes", id] as const,
  studentAccounts: () => ["classes", "student-accounts"] as const,
  assignments: (filters: Record<string, unknown>) => ["assignments", filters] as const,
  assignment: (id: string) => ["assignments", id] as const,
  assignmentPreview: (paperId: string) => ["assignments", "preview", paperId] as const,
  assignmentReport: (id: string, classId?: string | null) =>
    ["assignments", id, "report", classId ?? null] as const,
  assignmentSubmissions: (id: string, classId?: string | null) =>
    ["assignments", id, "submissions", classId ?? null] as const,
  questionAnswers: (id: string, questionId: string, classId?: string | null) =>
    ["assignments", id, "questions", questionId, "answers", classId ?? null] as const,
  assignmentRetries: (id: string, classId?: string | null) =>
    ["assignments", id, "retries", classId ?? null] as const,
  assignmentRetryQuestions: (id: string, classId?: string | null) =>
    ["assignments", id, "retry-questions", classId ?? null] as const,
  assignmentStudentRetries: (id: string, studentId: string) =>
    ["assignments", id, "retries", "students", studentId] as const,
  submissionReview: (id: string) => ["submissions", id] as const,
  // 批改队列（T6c，`getGradingQueue`/`resumeGradingQueue`）暂未合入，键先占位，
  // 用独立前缀（不是 `["queue", ...]`）以免与既有的识题队列 `qk.queue()` 混淆。
  gradingQueue: () => ["grading-queue"] as const,
  myAssignments: () => ["student", "assignments"] as const,
  mySubmission: (id: string) => ["student", "submissions", id] as const,
  myRetries: (submissionId: string) => ["student", "retries", submissionId] as const,
  myResult: (id: string) => ["student", "submissions", id, "result"] as const,
  myMistakes: (includeMastered: boolean) => ["student", "mistakes", includeMastered] as const,
  practiceOptions: () => ["student", "practice", "options"] as const,
  myPractice: () => ["student", "practice"] as const,
  practiceSession: (id: string) => ["student", "practice", id] as const,
  // 13 追加需求「评语模板」：按类别（逐题 / 总评）分条目缓存；不传 kind 是两类共用的前缀。
  commentTemplates: (kind?: CommentTemplateKind) =>
    kind ? (["commentTemplates", kind] as const) : (["commentTemplates"] as const),
  // 14-FB4：运营端系统健康（GET /platform/health）。
  platformHealth: () => ["platform", "health"] as const,
  // 14 Wave B（FB1）：平台运营的租户 / 用户列表；["platform","tenants"]、["platform","users"] 是写操作的失效前缀。
  platformTenants: (query: Record<string, unknown>) => ["platform", "tenants", "list", query] as const,
  platformTenant: (id: string) => ["platform", "tenants", id] as const,
  platformUsers: (query: Record<string, unknown>) => ["platform", "users", "list", query] as const,
  // docs/plan/14 Wave B（FB3）：运营配额与账单。`platformQuotas()` 是列表 key 的公共前缀，改/删配额后整体失效。
  platformQuotas: () => ["platform", "quotas"] as const,
  platformQuotaList: (query: Record<string, unknown>) => ["platform", "quotas", "list", query] as const,
  platformUsage: (month: string, tenantId?: string) => ["platform", "usage", month, tenantId ?? null] as const,
  // 挂在 ["platform","tenants"] 前缀下：建 / 改 / 删租户后随列表一起失效，下拉不会停在旧数据上。
  platformTenantOptions: () => ["platform", "tenants", "options"] as const,
  // 14-FB2：运营端模型池（/platform/model-profiles、/platform/models/presets）。API Key 永不进 key。
  platformModelProfiles: () => ["platform", "model-profiles"] as const,
  platformModelPresets: () => ["platform", "model-presets"] as const,
  // 14 Wave C（FC1）：校管教师管理、审计、概览。["school","members"]、["school","invitations"] 是写操作的失效前缀。
  schoolMembers: (query: Record<string, unknown>) => ["school", "members", "list", query] as const,
  schoolInvitations: (query: Record<string, unknown>) => ["school", "invitations", "list", query] as const,
  platformAuditLogs: (query: Record<string, unknown>) => ["platform", "audit-logs", query] as const,
  schoolAuditLogs: (query: Record<string, unknown>) => ["school", "audit-logs", query] as const,
  schoolOverview: (query: Record<string, unknown>) => ["school", "overview", query] as const,
  // 14-FC2：任教教师选择器的候选（GET /school/members?role=teacher，全量翻页）；["school","members"] 是写操作的失效前缀。
  classTeacherOptions: () => ["school", "members", "class-teacher-options"] as const,
  // 14 Wave C（FC3）：校管的校本题库与学校报表。`schoolBank()` 是下架后整体失效的前缀。
  schoolBank: () => ["school", "bank"] as const,
  schoolQuestions: (query: Record<string, unknown>) => ["school", "bank", "list", query] as const,
  schoolQuestion: (id: string) => ["school", "bank", "detail", id] as const,
  schoolContributions: () => ["school", "bank", "contributions"] as const,
  // 14-G2：校管人员关系（GET /school/people）。成员 / 名册写操作按 ["school","people"] 前缀失效。
  schoolPeople: (includeArchived: boolean) => ["school", "people", includeArchived] as const,
  schoolAssignments: (query: Record<string, unknown>) => ["school", "assignments", query] as const,
  schoolReport: (kind: "overview" | "classes" | "mastery" | "teachers", query: Record<string, unknown>) =>
    ["school", "reports", kind, query] as const,
  // 14 Wave D（FD1）：运营内容——公共题库 / 标签目录 / 组卷预设。各自的第一段是写操作的失效前缀。
  platformPublicBank: () => ["platform", "public-bank"] as const,
  platformSchoolPool: (query: Record<string, unknown>) => ["platform", "public-bank", "pool", query] as const,
  platformPublicQuestions: (query: Record<string, unknown>) => ["platform", "public-bank", "list", query] as const,
  platformPublicQuestion: (id: string) => ["platform", "public-bank", "detail", id] as const,
  tagCatalogAll: (scope: "platform" | "school") => ["tag-catalog", scope] as const,
  tagCatalog: (scope: "platform" | "school", query: Record<string, unknown>) => ["tag-catalog", scope, query] as const,
  platformPaperPresets: () => ["platform", "paper-presets"] as const,
  // 14 G1：运营端租户人员与班级关系（挂在租户前缀下，租户状态变更时一并失效）；待采纳池单题详情。
  platformTenantPeople: (tenantId: string) => ["platform", "tenants", tenantId, "people"] as const,
  platformSchoolPoolQuestion: (id: string) => ["platform", "public-bank", "pool-detail", id] as const,
} as const;
