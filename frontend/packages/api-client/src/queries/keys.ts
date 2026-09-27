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
} as const;
