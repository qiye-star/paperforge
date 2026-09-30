# @jianti/teacher

教师工作台：导入 PDF → 审核识题 → 题库 → 变式 → 组卷打印 → 班级/作业/批改。承载旧系统（tag `legacy-nextjs-final`）
的全部题库与组卷能力，外加多角色平台新增的班级与作业。

## 职责

上传与识题审核、题库检索与维护、变式生成、组卷/试卷库/打印、班级与学生名单、布置作业与批改、模型配置与用量。

## 目录

```
src/
├─ main.tsx · App.tsx      路由注册（createBrowserRouter，壳外路由声明在壳路由之前）
├─ ShellLayout.tsx         <AppShell> + useShellSession；navItems 按 工作台 / 备课 / 教学 / 设置 分组、纯文字
├─ roleGate.tsx            学生身份登进教师端时说明原因、给出退出 / 去学生端
├─ auth/CallbackPage.tsx   /auth/callback 路由组件（真正的鉴权逻辑在 @jianti/api-client 的 auth/）
└─ features/
   ├─ upload/       上传工作台（/）
   ├─ review/       审核工作台（/documents/:documentId/review，壳外）
   ├─ bank/         题库（/bank）+ edit/ 就地编辑与原卷对照 + variations/ 变式生成
   ├─ papers/       试卷库（/papers）、组卷（/papers/new、/papers/:paperId，壳外）、打印（…/print、…/print/answers，壳外）
   ├─ classes/      班级与学生名单（/classes）
   ├─ assignments/  作业列表（/assignments）+ 卷库里的 AssignDialog「布置为作业」（个人模式隐藏）
   ├─ grading/      批改台与报表（/assignments/:assignmentId）
   └─ settings/     models（/settings/models 模型配置）、usage（/settings/usage 用量与费用）
```

路由清单以 `App.tsx` 为准；`bank`、`settings/models`、`review` 等按路由懒加载（体积预算）。

## 常用命令

```bash
pnpm --filter @jianti/teacher dev         # :5173
pnpm --filter @jianti/teacher typecheck
pnpm --filter @jianti/teacher test
pnpm --filter @jianti/teacher build
```

## 边界与约束

**登录壳**：`auth/CallbackPage.tsx` 拿到 `handleAuthCallback()` 的 returnTo 后必须用 `useNavigate()` 站内跳转，
不能 `window.location.assign()`（access token 在内存里，整页跳转会清空会话，表现为「登录成功又回登录页」）。
壳外路由（审核台、组卷、打印）各自包 `<RequireAuth app="teacher">`。

**上传（`upload/`）**
- 浏览器 pdf.js 渲染，**不要搬到服务端**：渲染成本在教师本机，服务端不解析不可信 PDF。参数：`scale 1.65`、
  `toBlob("image/jpeg", 0.9)`。
- 渲染完必须释放画布：`canvas.width = 1; canvas.height = 1`，否则上百页会打满内存。
- 上送的 `textParseResult` 一律经 `@jianti/domain` 的 `parseTextLayerDocument`（`hooks/buildTextParseResult.ts`）。
- 导入查重：`runFilePipeline` 终态 `duplicate_name` / `duplicate_content`（都不是失败，不给通用重试；`allowDuplicate`
  同时进两个开关）；`?answerImport={documentId}` 深链打开答案补录弹窗。
- 状态标记走 `lib/taskMarks.ts`，朱红只给「待审核」。

**审核台（`review/`）** —— 全项目最难改的部分
- 双 Context + `reviewMachine.ts` 状态机；保存按 part 分别比较，答案区 `PUT {part: "answer"}`。
- 必须保留：**百分比坐标系**（bbox 存百分比，与缩放无关）、指针捕获、边界钳制、程序化滚动锁、跨页 region、
  键盘删除排除输入框内、`useDragBox` 的 3px 点击死区、几何没变的框动作是空操作。
- `CropPreview` 的 effect 不能依赖 `bbox`（否则拖拽时每帧重新解码整张页面图）。
- 深链 `?question={id}`（`reviewPaths.ts` 统一地址）；键盘：↑/↓/J/K 切题、Enter 通过并跳下一题。
- 待绑定图片（`LooseImagePanel`/`LooseImageRail`）：勾选清单，≥ 2 题由服务端落成共用材料的图；入库被 `pending_images` 挡住时提示条逐条定位。
- 合并显示（`MergeNotice`）：「入库后合并 N 题」只是提示，不进入库门槛。
- 「显示连线」等视图偏好只记在本机（`reviewViewPrefs.ts`，读写包 try/catch）。

**题库（`bank/`）**
- `useSearchParams` 是检索状态唯一真相（`bankFilters.ts` 派生查询），220ms 防抖 + `AbortController`（被 abort 的请求不重试）。
- **没有任何本地乐观计数**：变更后 `invalidateQueries`，数字以服务端为准。
- 变式生成（`variations/`）：纯 reducer 状态机；幂等键、409/僵尸/网络中断三类失败换键规则；「网络中断」按时间判定
  （30 秒未见运行才下结论）；关闭前先 `checkReplayBeforeClose`（5 秒超时兜底）。`generateVariations` 刻意不设 `idempotent`。
- 就地编辑 `QuestionEditSheet`（服务端权威刷新后关闭）+ 原卷对照 `SourceCompareSheet`（非模态伙伴面板，Esc 只关伙伴）。

**组卷与打印（`papers/`）**
- `paperReducer.ts` + `paperFingerprint`/`deriveSaveStatus` 脏标记；`usePaperSave.ts` 显式保存、`useBlocker` + `beforeunload` 离开确认。
- 选题篮是题库页内存状态，经 `?ids=` 交接进组卷页（**不做「选题篮」页签**）；`fetchApprovedQuestions` 已分批（100 个一批）。
- `PaperSheet.tsx` 是纯组件；`PrintPage.tsx` 等题图全部加载完才 `window.print()`（`waitForPrintAssets.ts`）。
- 界面样式 `papers.css`/`library.css`/`print.css` 只用令牌；卷面打印规则在 `@jianti/ui` 的 `paper-sheet.css`（豁免令牌约束）。

**作业与批改（`assignments/`、`grading/`）**
- 批改台 mutation 要手传 `assignmentId`（失效逻辑见 `api-client/queries/grading.ts`，URL 只带 `submissionId`）。
- 按题目 / 按学生 / 报表 / 重练四个视图；键盘 J/K/数字键/Enter；常用评语 `CommentTemplatePicker`/`CommentTemplateManager`。
- 13c：`AssignDialog` 有「交后重练」分组；`RetryView` 只读，重练标注不计入作业成绩。

**设置**：`settings/models`（模型编辑进侧拉 `Sheet`，API Key 只显示掩码）、`settings/usage`（图表配色随主题走 `useThemeColors()`）。

## 当前落地范围

以上全部功能区均已落地（阶段 10、10c~10f、11、12、13、13c）。teacherMode 的写路径（个人/学校模式切换）与学段/学科服务端化
未做：学段/学科仍是本机存储（`useEducationScope`）。

## 不做

`.jianti` 共享包（决策 15）、组卷模板工作室的 55 参数调节器（决策 16）、服务端 PDF 导出（决策 14，用浏览器打印）。

## 相关文档

`docs/rebuild/10`、`10c`~`10f`、`11`、`12`、`13`（含各阶段文末执行记录）；`docs/plan/13c-作业交后重练-实施计划.md`；
第三方声明见 `THIRD_PARTY_NOTICES.md`。
