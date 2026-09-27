# 旧 `router.refresh()` / `window.location.reload()` 迁移清单

docs/rebuild/09 阶段范围收窄到 AppShell 外壳，不建业务页面（那是 10~12 阶段的事），所以这里
只是**清单**，不是已经接好的失效调用——10~12 阶段落地对应页面时，照下表把旧调用点换成
`queryClient.invalidateQueries({ queryKey: qk.xxx() })`，换一条勾一条。

清单本身来自对旧系统 `components/` 的穷举 grep（`grep -rn "router.refresh()\|window.location.reload()" components/`），
共 19 处，逐条列在这里，不是 docs/rebuild/09 文档写的"17+3=20"（数出入以这份实测清单为准）。

| 旧调用点 | 触发场景 | 应改用的 `qk` 失效 | 状态 |
|---|---|---|---|
| `AppShell.tsx:117` | 切换个人/学校模式 | `qk.tenantSettings()` | 本阶段不适用——契约里还没有 PATCH，模式切换按钮本身没搬（见 docs/rebuild/09 范围决策 3），10 阶段补 PATCH 时一起接 |
| `AssignmentCreator.tsx:34` | 创建作业后跳转 | 13 阶段自己的 `qk.assignments()`（本阶段的 `qk` 里还没有这个 key，13 阶段按需加） | 待 13 阶段 |
| `PaperLibrary.tsx:118` | 重命名试卷 | `invalidatePapers` / `qk.paperLibrary()` | **已替换（12，`queries/papers.ts::useUpdatePaperMeta`）** |
| `PaperLibrary.tsx:129` | 移动试卷（文件夹） | `invalidatePapers` / `qk.paperLibrary()` | **已替换（12，`queries/papers.ts::useUpdatePaperMeta`）** |
| `PaperLibrary.tsx:136` | 删除试卷 | `invalidatePapers` / `qk.paperLibrary()` | **已替换（12，`queries/papers.ts::useDeletePaper`）** |
| `PaperLibrary.tsx:144` | 复制试卷 | `invalidatePapers` / `qk.paperLibrary()` | **已替换（12，`queries/papers.ts::useCopyPaper`）** |
| `PaperLibrary.tsx:152` | 其他试卷库批量操作 | `invalidatePapers` / `qk.paperLibrary()` | **已替换（12，`queries/papers.ts::useCreatePaper`/`useSavePaper`，及 `queries/paperFolders.ts` 的三个文件夹 mutation）** |
| `QuestionBank.tsx:363`（`window.location.reload()`） | 采用变式后整页刷新 | `qk.bankOverview(filters)` / `qk.question(id)` | 待 11 阶段 |
| `RecentDocuments.tsx:120` | 删除文档 | `qk.documents()` | 待 10 阶段 |
| `RecentDocuments.tsx:167` | 重试识别 | `qk.documents()` / `qk.document(id)` | 待 10 阶段 |
| `RecentDocuments.tsx:203` | 批量操作 | `qk.documents()` | 待 10 阶段 |
| `RecentDocuments.tsx:230` | 其他文档列表变更 | `qk.documents()` | 待 10 阶段 |
| `UploadWorkbench.tsx:294` | 创建临时文档记录后 | `qk.documents()` | 待 10 阶段 |
| `UploadWorkbench.tsx:311` | 创建正式文档记录后 | `qk.documents()` | 待 10 阶段 |
| `UploadWorkbench.tsx:327` | 上传页面后 | `qk.document(id)` | 待 10 阶段 |
| `UploadWorkbench.tsx:336` | 入队/重试识别后 | `qk.queue()` / `qk.document(id)` | 待 10 阶段 |
| `UploadWorkbench.tsx:347` | 其他上传流程变更 | `qk.documents()` / `qk.queue()` | 待 10 阶段 |
| `ReviewWorkspace.tsx:216`（`window.location.reload()`） | 识别完成/进入复核 | SSE `done` → `invalidateQueries({ queryKey: qk.documentReview(id) })`，重取走 MERGE（保选中/滚动），不整页刷新 | **已替换（T18，`features/review/ReviewPage.tsx` `handleDocumentEvent`）** |
| `ReviewWorkspace.tsx:719`（`window.location.reload()`） | 有新结果可用提示的按钮 | 同上，`qk.documentReview(id)`（重识别/补题/答案导入等落库路径统一 `invalidateQueries`） | **已替换（T18，同上 + `reviewQueries.ts` 各 mutation 的 `onSuccess`）** |
