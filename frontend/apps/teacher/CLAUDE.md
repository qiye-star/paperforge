# @jianti/teacher

教师工作台。**MVP 的主体**，承载旧系统的全部题库与组卷能力。

> 当前状态：骨架 + 登录壳（`src/auth/`，docs/rebuild/05）+ AppShell 接线
> （`src/ShellLayout.tsx`，docs/rebuild/09）。功能区（`src/features/`）尚未创建，
> 各导航项目前是 `@jianti/ui` 的 `PlaceholderPage`，实施见 `docs/rebuild/10`、`11`、`12`。
>
> **后续状态（2026-09-26，docs/rebuild/10 已执行）**：`src/features/` 已建，含 **upload**（上传工作台，
> 挂在 `/`：拖拽/配对提示/队列视图/并发面板/答案卷导入）与 **review**（审核工作台，挂在
> `/documents/:documentId/review`：双 Context 状态机、连续滚动页面舞台与框选、题目列表/编辑器、
> 双路差异面板、图片资产画廊、就绪提示条与入库门槛）。原首页仪表盘移到 `src/Home.tsx` 并挂在
> `/dashboard`（不在导航里，等 11/12 阶段接真实统计）。**仍是占位**：题库、组卷、班级、作业、
> 设置各页（`PlaceholderPage`）。路由注册与页面结构见 `App.tsx` 与 `src/features/*/index.ts`。
>
> **10d（2026-09-27，`docs/rebuild/10d`）**：`features/review/` 新增 `MissingCheckBar`（漏题检查）、`MaterialEditor`/
> `MaterialCreatePanel`（共用材料）、`Disclosure`（逐题复位的折叠块）、`stageScroll.ts`（定位滚动的纯计算）；`PageStage`
> 画全题框线（状态色、`auto_vision` 虚线、答案区浅线、材料蓝框）并提供定位 + 高亮；单个 keydown 监听里加了 ↑/↓/J/K 切题、
> Enter 通过并跳下一题；`documentEventNotice.ts` 的阶段/逐题文案对齐后端真实取值。`features/upload/` 的
> `buildTextParseResult` 上送 `spans`/`diagnostics`/`materials`。
>
> **10e（2026-09-27，`docs/rebuild/10e` §四）**：`features/review/` 新增 `LooseImagePanel`（待绑定图片的绑定面板，
> 右栏与材料面板同位）、`answerConnectors.ts`（题框 → 答案区连线的纯几何）、`reviewViewPrefs.ts`（「显示连线」的
> 本机偏好，读写包 try/catch）；reducer 加 `looseImages`/`selectedLooseImageId` 与 `boxMode = "answer"`
> （`PATCH_ANSWER_BOX`/`ADD_ANSWER_REGION`/`REMOVE_ANSWER_REGION`），几何没变的框动作是空操作；`useDragBox` 有 3px
> 点击死区、拖答案区派发 `PATCH_ANSWER_BOX`；保存按 part 分别比较、答案区 `PUT {part: "answer"}`；`QuestionEditor`
> 的数字微调改为订阅视图侧（`useOptionalReviewView`）。
>
> **10e §八**：左栏「题图绑定」（`LooseImageRail`）；绑定面板改勾选清单（默认勾下一题 + 再下一题，≥ 2 题发 `{questionIds}` 由服务端落成共用材料的图，
> 已绑定的「修改绑定」走 `rebind`，页面上点已绑定的图回到面板）；`imageConnectors.ts`（右侧题图 → 题目连线，同一层 SVG）；右栏双路差异排第一。
>
> **10f（2026-09-27，`docs/rebuild/10f` §一~§三）**：`features/upload/` 的导入查重——`runFilePipeline` 新增终态 `duplicate_name`（注册 409，
> 什么都没传）/ `duplicate_content`（入队 409，`documentId` 是这次上传的），`allowDuplicate` 同时进 `allowDuplicateName`/`allowDuplicateContent`；
> `runAnswerImportPipeline` 同样处理同名。`lib/duplicateDocument.ts`（`extra` 解析 +「M月D日 HH:mm」+ 状态词 + 说明文字的纯函数）；
> 任务行按 §2.3 表渲染「该文档已上传 / 内容与已有文档相同」与「查看已有的」「仍然上传」「用已有的」「仍然识别」（都不是失败，不给通用重试 /
> 查看审核）；「用已有的」= `hooks/useDiscardDuplicateUpload`（审核台的 `deleteDocument(…, with_questions)`）+ 站内跳转；`UploadPage` 记住点过
> 「仍然…」的文件名，之后的「重试」照样带 `allowDuplicate`。答案卷弹窗同名时给同样的说明与两个按钮。
>
> **10f（2026-09-27，`docs/rebuild/10f` §五、§六）**：`features/review/` 的同一道题合并显示——深链 `?question={id}`（`ReviewSession`
> 挂载后走 `revealQuestion`，找不到就忽略；地址统一在 `reviewPaths.ts`）；列表「合并 / 已合并」小标记；右栏差异面板之后的 `MergeNotice`
> （入库后合并的原句 +「不是同一道题」、「已在题库合并显示，另见：」+「设为主版本」「拆开」、「已标为不是同一道题」；来源文字走
> `@jianti/domain` 的 `formatQuestionSource`，链接站内跳转、有未保存改动先问）；reducer 加 `sources`/`merge`/`mergeTarget`/`mergeOptOut`
> 与 `APPLY_SERVER_QUESTION_MERGE`（MERGE 对脏题也跟服务端），投影按身份比这四个字段；漏题检查条「入库后合并 N 题」只是提示、不进入库门槛。
>
> **11（2026-09-27，`docs/rebuild/11`）**：`/bank` 已落地，`features/bank/` 从 `PlaceholderPage` 换成完整的题库页——
> `BankPage.tsx`（容器：`useSearchParams` 是唯一真相，`bankFilters.ts` 派生查询、220ms 防抖 + `AbortController`、按
> 「学科|学段」隔离的检索失败回退、服务端权威计数——没有任何本地乐观加减）、`FolderTree.tsx`（自定义文件夹 + 智能目录，
> 与后端 `folders.py` 同款环保护）、`SearchBar.tsx`、`QuestionGrid.tsx`/`QuestionCard.tsx`（合并卡片来源行、拆开/设为主版本、
> 无答案标记、材料折叠、变式入口置灰）、`SelectionBasket.tsx`（跨页/跨筛选保留选择）、`BulkActions.tsx`（批量移动/删除，
> 「有题目已被组卷或作业引用」的拒删文案）、`TeacherProfileDialog.tsx`；地基三件套 `bankFilters.ts`/`useDebouncedValue.ts`/
> `bankErrors.ts`（`describeBankError`，只按 `error.code` 分支）。`features/upload/UploadPage.tsx` 新支持
> `?answerImport={documentId}` 深链，供题库/审核台跳转打开答案补录弹窗。变式生成对话框
> `features/bank/variations/`（`VariationDialog.tsx`/`CandidateReview.tsx`/`useVariationRun.ts`/`variationRunMachine.ts`，
> 纯 reducer 驱动的状态机：幂等键、409/僵尸/网络中断三类失败的换键规则、采用/放弃）已并入分支头：「网络中断」按时间判定
> （30 秒未见运行才下结论，计时器被节流/冻结/休眠打断过就从当前时刻重新起算，不误判仍在正常进行的运行）；关闭时若还留着
> 待重放的旧键，先按键查一次（`checkReplayBeforeClose`，5 秒超时兜底）——查到候选已就绪就直接进审阅、还在跑就留在运行中，
> 只有查不到或已终态才真的关闭。执行记录见 `docs/rebuild/11` 文末。

> **12（2026-09-28，`docs/rebuild/12`）**：`/papers` 已落地，`features/papers/` 从 `PlaceholderPage` 换成三组界面——
> 组卷工作台（`PaperBuilderPage.tsx`：`paperReducer.ts` 状态机 + `paperFingerprint`/`deriveSaveStatus` 脏标记（D3）、
> `usePaperSave.ts`（显式保存、`useBlocker` + `beforeunload` 离开确认）、`QuestionPicker.tsx`（左栏复用
> `features/bank` 的 `SearchBar`/`useBankOverview`，教学范围取试卷自己的学科/学段，**R17 不做「选题篮」页签**——
> 选题篮是题库页内存状态，已经经 `?ids=` 交接进来）、`SectionEditor.tsx`/`ItemList.tsx`/`PaperPreview.tsx`/
> `SmartFillPanel.tsx`/`TemplateDialog.tsx`（我的模板，D4）/`ItemToolbar.tsx`（浮动工具条，R24）/
> `BuilderSettings.tsx`/`LayoutPicker.tsx`）；试卷库（`PaperLibraryPage.tsx`/`PaperFolderTree.tsx`/`PaperTable.tsx`/
> `PaperDetailsPanel.tsx`，文件夹规则与题库同款）；打印（`PaperSheet.tsx`——纯组件，可选 `selection` 属性驱动
> 浮动工具条；`PrintPage.tsx`/`waitForPrintAssets.ts`——弱网下等题图全部加载完才 `window.print()`）。壳外路由
> `/papers/new`、`/papers/:paperId`、`/papers/:paperId/print`、`/papers/:paperId/print/answers` 声明在壳路由之前
> （R19）；壳内 `/papers` → `PaperLibraryPage`。样式：`papers.css`（组卷）、`library.css`（试卷库）、`print.css`
> （打印页裸布局），三个都只引用 `@jianti/ui` 的令牌；卷面本身的打印规则在 `@jianti/ui` 的 `paper-sheet.css`
> （见 `frontend/CLAUDE.md`）。执行记录见 `docs/rebuild/12` 文末。

> **09b（2026-09-27，`docs/rebuild/09b`）**：`Home.tsx` 与 `/dashboard` 已删除（示例数据页）；`ShellLayout` 的导航按
> 工作台 / 备课 / 教学 / 设置 分组、只有文字（「模型用量」改名「用量与费用」）；审核台左栏题号用 `@jianti/ui` 的 `QuestionNumber`
> （未通过红圈、选中实心），编辑器文案「识别结果」「建议标签」、自动标签角标「自动」；设置两页页眉改「设置 / …」、图表配色对齐令牌。
>
> **09c（2026-09-28，`docs/rebuild/09c`，`feature/09c-ui-motion` 未合入 main）**：组件、动效与深色模式，工作台与题库重排。
> `features/upload/`：页头摘要 + 队列弹出层（`QueuePopover`）、可折叠导入面板（`ImportPanel`）、选中文件清单（`PickedFileList`，
> 拖放点选改为「并入」而不是整批替换）、整页拖放遮罩、状态标记走 `taskMarks.ts`（朱红只给「待审核」）。`features/bank/`：
> 平铺目录 + 吸顶筛选条（含年级筛选，可与文件夹/地区/教材组合）、题目卡、浮动操作条（`BulkActions.tsx` 已改名
> `SelectionBar.tsx`）、选题篮面板；新增 `bank/edit/` 目录——就地编辑面板 `QuestionEditSheet`（服务端权威刷新后关闭）+ 原卷
> 对照 `SourceCompareSheet`（`Sheet` 的非模态伙伴面板，Tab 循环含伙伴、Esc 只关伙伴、未保存先问，上一题/下一题两栏同步）；
> `bank/variations/` 的 `VariationDialog` 换成共用 `Dialog`/`Select`。`features/review/` 顶部两行工具栏并成一行，左栏筛选换
> `SegmentedControl`，差异面板收起展开用 `Collapse`，8 处原生弹窗与 5 处原生下拉换掉。`features/settings/`：模型编辑进侧拉
> `Sheet`，`settings/shared/ConfirmDialog.tsx` 已删除（改用 `@jianti/ui` 的 `ConfirmDialog`），图表配色随主题走
> `useThemeColors()`；`models`/`usage` 两页页头换成共用 `PageHeader`。全站原生 `<select>`（25 处）与 `window.prompt/confirm`
> （16 处）、5 个手写弹窗全部替换为 `@jianti/ui` 组件，根 `eslint.config` 拦截生效。`bank`/`settings/models`/`review` 三个路由
> 改按路由懒加载（体积预算需要）。深色模式与「减少动态效果/透明度」全站生效；三个应用共用的主内容滚动容器是 `.app-main`
> （路由切换时归零，纯查询参数变化不动）。测试改用 `@jianti/ui/test-utils`。执行记录见 `docs/rebuild/09c` 文末。

> **13（2026-09-29，`docs/rebuild/13` 文末执行记录）**：`features/classes/`（`/classes` 班级页）、`features/assignments/`
> （`/assignments` 作业列表 + 卷库详情栏的 `AssignDialog`「布置为作业」，个人模式隐藏）、`features/grading/`（`/assignments/:id`
> 批改台：按题目 / 按学生 / 报表；客观题默认收起、分数按钮排、常用评语 `CommentTemplatePicker`/`CommentTemplateManager`、
> J/K/数字键/Enter）。`src/roleGate.tsx`：学生身份登进教师端时说明原因、给出退出 / 去学生端。批改台的 mutation 要手传
> `assignmentId`（失效逻辑见 `api-client/queries/grading.ts`）。

> **13c（2026-09-29）**：`AssignDialog` 新增「交后重练」分组（开关 / 答案何时可见 / 原题·换题）；批改台新增「重练」页签
> （`grading/RetryView.tsx`：设置保存、每名学生的次数与成绩、逐次逐题回顾、每题正确率；只读，标注不计入作业成绩）。

## 登录壳

`src/auth/CallbackPage.tsx` 是 `/auth/callback` 的路由组件，`App.tsx` 用
`createBrowserRouter` 把它跟 `<RequireAuth app="teacher">` 包起来的首页分开注册。
真正的鉴权逻辑在 `@jianti/api-client` 的 `auth/`，这里只是接线——三个 app 的接线方式应该
完全一样，`student`/`admin` 09 阶段落地页面时照抄了这个文件的结构（admin 因为双认证池
多了 `AdminGate`/`LoginChoice`，见 `apps/admin/CLAUDE.md`）。

## AppShell 接线

`src/ShellLayout.tsx` 组合 `@jianti/ui` 的 `<AppShell>` 与 `@jianti/api-client` 的
`useShellSession()`，只持有教师端自己的 `navItems` 数组（09b 起按分组、只有文字，见 `docs/rebuild/09b` 第四节）。账号菜单、教学范围选择器、教师模式展示都在 `<AppShell>`
内部，这里不重复实现。

## 功能区

```
src/features/
├─ upload/    上传工作台：拖拽、批量、并发控制、模型选择    → docs/rebuild/10
├─ review/    审核工作台：页面舞台、框选、题目编辑器        → docs/rebuild/10
├─ bank/      题库：检索、文件夹、智能目录、变式生成        → docs/rebuild/11
├─ papers/    组卷与试卷库、A4 打印                        → docs/rebuild/12
├─ classes/   班级与学生名单                               → docs/rebuild/13
└─ assignments/ 布置作业、批改台、报表                      → docs/rebuild/13
```

## 三个最难的部分

**1. 浏览器 pdf.js 渲染（`upload/`）—— 保留，不要搬到服务端**

这是旧系统一个真正正确的架构决策：渲染成本在教师本机、服务端不解析不可信 PDF、Python 后端因此不需要 PyMuPDF。参数照搬：`scale 1.65`、`toBlob("image/jpeg", 0.9)`。

**必须保留的内存管理技巧**（旧 `UploadWorkbench.tsx` 第 62-63 行）：

```ts
canvas.width = 1; canvas.height = 1;   // 强制释放，否则上百页会打满内存
```

**2. 审核工作台（`review/`）—— 全项目最难改写的组件**

旧 `components/ReviewWorkspace.tsx` 是 935 行、27 个 `useState`、9 个 `useRef` 的单函数。拆成 `PageStage` / `BoxOverlay` / `QuestionEditor` / `AssetGallery` + `useReducer` 状态机。

必须原样保留的交互细节（详见 `docs/rebuild/10` 第 2.3 节）：**百分比坐标系**（bbox 存百分比，与缩放无关）、指针捕获、边界钳制、程序化滚动锁、跨页 region、键盘删除要排除输入框内。

必须修掉的性能 bug：`CropPreview` 的 `useEffect` 依赖 `bbox`，导致拖拽时每帧重新解码整张页面图。

**3. 题库（`bank/`）**

旧 `components/QuestionBank.tsx` 是 718 行、**45 个 `useState`**。拆成至少 4 个组件，检索状态放进 URL（`useSearchParams`），保留 220ms 防抖 + AbortController。

旧的 8 处手写乐观缓存修补改为 `invalidateQueries`，让服务端给权威数字。

## 不做

`.jianti` 共享包（决策 15）、组卷模板工作室的 55 参数调节器（决策 16）、服务端 PDF 导出第一版（决策 14，用浏览器打印）。
