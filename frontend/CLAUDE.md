# frontend/

pnpm workspace：3 个 SPA + 3 个共享包。

> **当前状态：骨架 + 生产构建配置（docs/rebuild/03）+ 登录壳（docs/rebuild/05）+
> 前端骨架与设计系统（docs/rebuild/09）已执行。** 三个 app 都接好了登录壳
> （`<RequireAuth>`/admin 自己的 `<AdminGate>` + 双入口 `<LoginChoice>`）、共享
> `<AppShell>`/`<AccountMenu>`（`@jianti/ui`）、通用 `http.ts`/`errors.ts`/查询层
> （`@jianti/api-client`）。业务页面在 09 当时是 `PlaceholderPage` 占位，10~14 阶段已逐步落地（截至 14 三个 app 均无占位页，见下面各阶段段落）；
> 具体范围收窄与已知缺口见 `docs/rebuild/09-前端骨架与设计系统.md`（teacherMode 写路径、
> 学段/学科服务端化都留给 10 阶段——后端契约要么还没实现要么压根没有对应字段）。
> 三个 `vite.config.ts` 的 `base` 已按 03 阶段的 Nginx 路由表配好，见下表。
>
> **后续状态（2026-09-26，docs/rebuild/10 已执行）**：教师端的**上传工作台**（`/`）与**审核工作台**
> （`/documents/:documentId/review`）已落地（`apps/teacher/src/features/{upload,review}`），原首页仪表盘
> 移到 `/dashboard`（不进导航）；`@jianti/api-client` 的查询层已按资源补齐；`@jianti/domain` 增加了
> 路径 A 的 `pdf/*` 解析与 `review/boxMath`。上面那句"teacherMode 写路径、学段/学科服务端化留给 10 阶段"
> 仍然部分成立：`GET /tenant/settings` 已在 10 阶段实现（写路径与模式切换按钮仍未做），学段/学科仍是
> 客户端本地存储（`useEducationScope`）。题库/组卷/班级/作业等页面仍是 `PlaceholderPage`，见 11~14 阶段。
>
> **10d（2026-09-27，`docs/rebuild/10d`）**：审核台细化（全题框线、点题定位高亮、键盘审核、漏题检查条、编辑器精简、
> 共用材料分组与编辑、「学科待确认」、「AI 建议」标签、可疑纠正标记）；`@jianti/domain` 的路径 A 产出逐题 `spans`、
> 解析诊断与共用材料（`parseTextLayerDocument` 一个入口，上传页与 `scripts/run-path-a.ts` 共用），题号锚点/分值/页眉页脚/
> 答案标签多处真卷修正；`@jianti/api-client` 新增 `materials.ts` 与标签建议的采纳/忽略。
>
> **10e（2026-09-27，`docs/rebuild/10e` §四）**：审核台的题图归属与答案区——待绑定图片（页上橙色虚线「待绑定」/
> 灰色点线「已忽略」，右栏绑定面板：候选「下一题」在前、「推荐」不预选、「其他题…」、「设为共用材料的图」、「忽略」；
> 漏题检查条「待绑定图片 N」，入库被 `pending_images` 挡住时提示条逐条定位）；答案区可拖动 / 增删，按 `part: "answer"`
> 落库；每页一层 SVG 画题框 → 答案区连线（视图菜单「显示连线」，只记在本机）。`@jianti/api-client` 新增
> `queries/looseImages.ts`。顺带修了两处 10d 遗留：零位移的一次点击会把自动框翻成 manual、下次通过时被 PUT
> （点击死区 + 几何空操作 + 按页对齐比较）；框选数字微调读的是被投影抹掉几何的旧值。
>
> **09b（2026-09-27，`docs/rebuild/09b`，决策 44~47）**：视觉改版与品牌——产品名「卷匠」、标志「圈题」；平台式布局（顶栏 +
> 分组侧栏）、藏青主色、红圈只表示「需要老师处理」；样式拆成 `packages/ui/src/styles/{tokens,legacy,base,shell,settings,bank,upload,review}.css`，
> 现役样式只引用令牌；不请求外部字体；界面文案不写「AI」。四个特效组件与 `/dashboard` 已删除。设计稿是设计画布「卷匠」页，见 `packages/ui/CLAUDE.md`。
>
> **10e §八（验收后补充）**：左栏「题图绑定」列出全部待绑定图片；绑定面板改为勾选清单（默认勾下一题 + 再下一题，≥ 2 题落成
> 共用材料的图，已绑定的可「修改绑定」，页面上点已绑定的图回到面板）；右侧题图 → 题目连线；右栏双路差异置顶。
>
> **11（2026-09-27，`docs/rebuild/11`）**：`apps/teacher` 的 `/bank` 落地为 `BankPage`（不再是 `PlaceholderPage`）——检索状态进
> URL、220ms 防抖 + `AbortController`、自定义文件夹 + 智能目录、批量移动/删除、教师档案弹窗、合并卡片的来源行/拆开/设为
> 主版本；旧版约 8 处手写乐观缓存修补全部改成 `invalidateQueries` 之后的服务端权威计数。`@jianti/api-client` 新增
> `bank.ts`/`questionFolders.ts`/`questionBulk.ts`/`variations.ts` 四个查询模块；`http.ts` 的被 abort 请求不再重试；
> `@jianti/ui` 的 `MathText.tsx` 补上 KaTeX 样式 import。变式生成对话框（`features/bank/variations/`）已并入分支头：
> 纯 reducer 状态机驱动幂等键/409/僵尸/网络中断的换键规则；「网络中断」按时间判定（30 秒未见运行才下结论，计时器被节流/
> 冻结/休眠打断过就重新起算，不误判仍在正常进行的运行）；关闭时若还留着待重放的旧键，先按键查一次（`checkReplayBeforeClose`，
> 5 秒超时兜底）——查到候选已就绪就直接进审阅、还在跑就留在运行中，只有查不到或已终态才真的关闭。执行记录见
> `docs/rebuild/11` 文末。
>
> **12（2026-09-28，`docs/rebuild/12`）**：`apps/teacher` 的 `/papers`（试卷库，壳内）与四个壳外全屏路由
> （`/papers/new`、`/papers/:paperId` 组卷；`/papers/:paperId/print`、`/papers/:paperId/print/answers` 打印，
> R19）已落地，`features/papers/` 从 `PlaceholderPage` 换成组卷工作台 + 试卷库 + 打印页三组界面。`@jianti/domain`
> 新增 `paper/` 子树（`paper-style`/`paper-presets`/`paper-numbering`/`paper-sheet-model`/`paper-items`，四套预设
> 逐字段照抄旧 `lib/paper-templates.ts`，黄金测试钉住）。`@jianti/api-client` 新增 `queries/{papers,paperFolders,
> paperTemplates}.ts`，`bank.ts::fetchApprovedQuestions` 改按 100 个一批分批请求（R18，配合 `deploy/nginx/nginx.conf`
> 的 `large_client_header_buffers 4 32k;` 兜住 500 个 uuid 的地址栏直接刷新）。`@jianti/ui` 新增
> `styles/paper-sheet.css`（从 `legacy.css` 逐字节迁出的卷面打印规则，紧跟在 `legacy.css` 之后 `@import`，**不受
> 09b 令牌/字号/字重约束**，R15，见 `packages/ui/CLAUDE.md`）。执行记录见 `docs/rebuild/12` 文末。
>
> **13 Phase A（2026-09-28，`docs/rebuild/13`，只做无界面的纯逻辑与查询层；页面等 09c 合入 `main` 后的 Phase B）**：
> `@jianti/domain` 新子目录 `src/answer/`：`imageResize.ts`（`planResize`）、`autosave.ts`（`AutosaveScheduler`，
> `flush()` 在最终保存失败时 reject，调用方必须 `try/catch` 后再交卷）、`mathSymbols.ts`（公式符号面板
> `insertSymbol`）、`answerDraft.ts`（`diffDrafts`/`toggleChoice`）。`@jianti/api-client` 新增六个查询模块
> `queries/{classes,assignments,grading,studentAssignments,mistakes,practice}.ts` + 批改队列 mutation（`setScore`/
> `adoptAiScore`/`adoptAllAiScores`/`rejectAiScores`/`updateComment`/`retrySubmissionGrading`/`publishAssignment`，
> URL 只带 `submissionId`，调用方需自己带 `assignmentId` 才能对上失效逻辑）；上传相关调用的网络错误统一包成
> `ApiError("upload_failed")`（带 `extra.step`/`uploaded`/`key`，供重试只重做未完成的一步）。`apps/student` 新增
> `vitest.config.ts` 与 `features/answering/compressImage.ts`（拍照压缩，透明 PNG 背景变黑、缺 10MB 二次预检等
> 已知问题见 `docs/rebuild/13` 文末）。页面（`/classes`、`/assignments`、学生端作答/结果/错题本/练习）待 09c。
>
> **09c（2026-09-28，`docs/rebuild/09c`，决策 45、46 修订、48~52 新增）**：组件、动效与深色模式——
> `@jianti/ui` 新增 17 个共用组件（`Select`/`Checkbox`/`Dialog`/`ConfirmDialog`/`PromptDialog`/`DialogProvider`/`Toast`/`Sheet`/
> `FloatingBar`/`DropOverlay`/`EmptyState`/`SkeletonRows`/`PageHeader`/`ThemeToggle`/`SegmentedControl`/`CountUp`/`Collapse`/
> `AnimatedList`），全部经 `LazyMotion strict` 只用 `m.*`（`motion.*` 会直接抛错），动画特性 `domMax` 从 `motionFeatures.ts`
> 异步分包加载；`tokens.css` 换成浅色 / 深色两套同名变量 + `theme.ts`/`useTheme` 外部 store，深色偏好与「跟随系统」/磨砂开关/
> 侧栏固定等本机偏好读写都在 `packages/ui/src/storage.ts`（try/catch，失败只在本次会话生效）；三个应用的主内容滚动容器统一是
> `<main class="app-main">`（`AppShell` 内部，路由变化时滚回顶部，纯查询参数变化不动）。教师端工作台、题库重排（新增就地编辑
> 面板 + 原卷对照，不改契约）、审核台/模型配置/用量页精修；全站原生 `<select>` 与 `window.prompt/confirm/alert` 已替换为共用
> 组件，根 `eslint.config` 新增拦截规则。测试改用 `@jianti/ui/test-utils`（`createUiMount`/`flushMotion`/`findSelect`/
> `dialogByTitle`/`submitPrompt` 等），组件挂载在 `document.body` 的（`Select` 列表、`Dialog`、`Sheet`、`Toast`）走 portal，测试查
> `document`/`$body` 而不是 `mounted.container`。执行记录见 `docs/rebuild/09c` 文末。

>
> **13 Phase B（2026-09-29，`docs/rebuild/13` 文末执行记录）**：教师端 `/classes`、`/assignments`、`/assignments/:id`（批改台 +
> 报表，`features/{classes,assignments,grading}`）与卷库「布置为作业」落地；学生端四项导航（作业 / 成绩 / 错题本 / 自主练习）与
> 壳外作答页（`apps/student/src/features/*`，学段刻度 `stage.tsx`、角色门 `roleGate.tsx`）落地；教师端也有角色门
> （`apps/teacher/src/roleGate.tsx`）。`@jianti/api-client` 新增 `queries/commentTemplates.ts`；`auth/` 增加整页刷新的静默恢复
> （`restoreSession`，`<RequireAuth>` 先恢复、恢复不了才跳 Casdoor）与带 `idTokenHint` 的登出（`LOGOUT_STATE` 回跳）。
> `tokens.css` 新增学生端操作色 `--act-fill`/`--act-fill-hover`/`--act-ring`；`.ui-pop` 层级 90（高于对话框）。

> **14-A7（2026-09-30，`docs/plan/14-B端-运营与学校管理-实施计划.md`）**：`apps/admin` 地基——按 `user.pool` 出运营/校管两套菜单
> （`src/nav.ts`）、`AdminGate` 依次恢复 `admin`/`admin-ops` 会话、角色门 + 路由级守卫、全部页面 lazy 占位、vitest 测试基建；
> `@jianti/ui` 新增通用 `DataTable`/`Pager`（`styles/components/data-table.css`）；`@jianti/api-client` 的 `useShellSession`
> 增加 `{ tenantSettings: false }` 选项（运营会话跳过租户设置请求）。

> **14（2026-09-30，`docs/rebuild/14` 文末执行记录）**：`apps/admin` 15 个页面全部落地（运营 / 校管两套菜单，路由表见 `apps/admin/CLAUDE.md`），不再有占位页。
> `@jianti/ui` 新增通用 `DataTable`/`Pager`（所有列表页）与从教师端提升的 `src/model/{PriceFields,ProviderAvatar,TemplatePicker,ModelPicker,providerLogos}`
> （`@lobehub/icons-static-svg` 依赖随之从 teacher 挪到 ui；ui 用结构类型，不 import api-client）；`@jianti/domain` 新增 `model/{price,discoveryWarnings}.ts`
> 与 `paper/paper-preset-resolve.ts`（`resolvePreset`/`latestPublishedVersion`/`newPaperSettingsFor`：优先 DB 定义、失败回落内置 v1）。
> `@jianti/api-client` 新增 `queries/` 模块：`platformTenants`/`platformUsers`/`platformModels`/`platformBilling`/`platformHealth`/`platformPublicBank`/
> `platformPaperPresets`/`tagCatalog`/`audit`/`schoolMembers`/`schoolOverview`/`schoolBank`/`schoolReports`/`schoolClassTeachers`/`rosterImport`/`paperPresets`/
> `questionVisibility`（对应 `qk.*`）；一次性初始密码相关的 mutation 一律 `gcTime: 0`，见 `apps/admin/CLAUDE.md`「一次性初始密码」。教师端：题库页
> 「全部/我的/校本/公共」范围切换（`SearchBar` 可选 `scope`）、批量「共享到校本库 / 取消共享」、`OriginBadge` 徽标、组卷 / 打印按试卷记录的预设版本渲染
> （`usePaperPresets` 失败立刻回落 v1，不阻断组卷）。`apps/admin/vitest.config.ts` 设 `testTimeout: 20000`。
> 生成类型缺字段时先 `make contract`（如后端新增 `isDefault` 会让教师端两处模型配置夹具 `tsc` 报错）。

## 结构与端口

| 包 | 名称 | 使用者 | dev 端口 | 生产 `base` |
|---|---|---|---|---|
| `apps/teacher` | `@jianti/teacher` | 教师 | 5173（根路径） | `/` |
| `apps/student` | `@jianti/student` | 学生 | 5174（`/student/` 下） | `/student/` |
| `apps/admin` | `@jianti/admin` | 平台运营 + 学校管理员 | 5175（`/admin/` 下） | `/admin/` |
| `packages/ui` | `@jianti/ui` | — | — | — |
| `packages/api-client` | `@jianti/api-client` | — | — | — |
| `packages/domain` | `@jianti/domain` | — | — | — |

`base` 必须是绝对路径且带尾斜杠（`/student/`，不是 `/student` 或 `./`）——
产物里的资源 URL 要与 nginx 的 `try_files` 回退路径对齐，相对路径在深层
路由刷新时会按当前 URL 解析出错误的资源地址。dev server 入口也跟着变成
带前缀的地址（如 `http://localhost:5174/student/`），裸 `/` 会 404。

后端 API 在 8000（`make api` 本地开发）/ 经 Nginx 的 `/api`（容器，见
`deploy/nginx/conf.d/jianti.conf`）。

## 依赖方向

```
apps/*  ──→  @jianti/ui  ──→  @jianti/domain
   │                              ▲
   └────→  @jianti/api-client ────┘
```

三条硬规则，由 `eslint-plugin-boundaries` 强制：

1. `apps/*` **之间不得互相 import**
2. `packages/*` **不得 import `apps/*`**
3. `@jianti/ui` 与 `@jianti/api-client` **不得互相 import**（UI 不直接取数，数据由 app 层注入）

## 技术选型

| 关注点 | 选择 |
|---|---|
| 构建 | Vite 6 |
| 路由 | React Router 7（data router，不做 SSR） |
| 数据层 | **TanStack Query** |
| 状态 | Query 缓存 + Context + useState（不引入 Redux/Zustand） |
| 样式 | **搬运旧的 `app/globals.css`**，见下 |
| 图标 / 公式 | `lucide-react` / `katex` |

## 两条容易踩的规则

**1. 不引入 Tailwind。** 旧系统装了但一个工具类都没用，1075 行全是手写语义化 CSS。跟着装只会带来两套并存的样式体系。CI 检查 `package.json` 无 tailwind 依赖。

**2. 业务代码只准判断 `error.code`，禁止匹配 `error.detail` 文案。** 旧系统用中文错误消息做正则来决定 HTTP 语义，是明确要消灭的技术债。

## 类型不手写

全部从后端 OpenAPI 生成：

```bash
make contract   # 导出 schema → 生成 TS 类型 → tsc 校验
```

CI 用 `git diff --exit-code frontend/packages/api-client/` 卡住契约漂移。

旧组件里有 `import type { ... } from "../lib/school-workflow"` 这类**从 server-only 模块引类型**的写法，一律改为从 `@jianti/api-client` 引入，**不要手抄**。

## 常用命令

```bash
pnpm install
pnpm -r build
pnpm lint                        # ⚠️ 不是 pnpm -r lint，见下
pnpm --filter @jianti/teacher dev
```

**`pnpm lint`，不是 `pnpm -r lint`。** boundaries 插件的 pattern 是相对
`boundaries/root-path`（frontend 根目录）匹配的；`pnpm -r lint` 会进到每个
子包目录里各跑一次自己的 `lint` 脚本——但三个 `apps/*` 根本没有声明 `lint`
脚本，会被静默跳过，而 `packages/*` 里跑起来的 eslint 又因为 cwd 不对，
`apps/*` 一个都匹配不上，all import 变成 `unknown`。`pnpm lint`（= 根
`package.json` 的 `eslint .`）从 frontend 根目录一次性跑全部文件，才是
boundaries 规则实际生效的跑法。
