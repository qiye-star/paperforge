# frontend/

pnpm workspace：3 个 SPA（`apps/*`）+ 3 个共享包（`packages/*`）。产品名「卷匠」，标志「圈题」。

> 注释里的「旧系统 `lib/…`、`components/…`」均指 tag `legacy-nextjs-final`（旧 Next.js 单体已从工作树删除，
> 用 `git show legacy-nextjs-final:<路径>` 查看）。

## 职责

教师、学生、平台/学校管理三端的浏览器前端。类型全部来自后端 OpenAPI，取数走 TanStack Query，
样式由 `@jianti/ui` 的令牌体系统一。

## 当前落地范围（后端/前端阶段 02~14 已完成）

| 应用 | 状态 |
|---|---|
| `apps/teacher` | 业务功能齐：上传、审核、题库（含变式）、组卷/试卷库/打印、班级、作业与批改台、模型配置与用量 |
| `apps/student` | 真实页面：作业、成绩、作答（壳外）、结果、错题本、自主练习、作业交后重练（13c） |
| `apps/admin` | 真实页面：双认证池登录壳 + 运营 / 校管两套菜单，15 个页面（租户、用户、班级与名册、公共/校本题库、标签、模型池、配额、账单、报表、健康、预设、审计），无占位页 |
| `packages/ui` | 09b 视觉/品牌 + 09c 17 个共用组件、动效、深色模式；卷面打印样式 |
| `packages/api-client` | 生成类型 + `http.ts`/`errors.ts` + `auth/` + `queries/` 全部资源模块 |
| `packages/domain` | 纯逻辑：学段学科、`pdf/` 路径 A 解析、`review/` 框几何、`paper/` 卷面模型、`answer/` 作答辅助 |

各包细节见各自 `CLAUDE.md`；各阶段执行记录在 `docs/rebuild/NN-*.md` 文末。

B 端（14）在各包里的落点：

- `apps/admin`：15 个页面（运营 / 校管两套菜单，按 `user.pool` 分；`src/nav.ts` 是路由表唯一数据源，`AdminGate` 依次恢复 `admin`/`admin-ops` 会话，角色门 + 路由级守卫），
  路由表与硬规则见 `apps/admin/CLAUDE.md`；`vitest.config.ts` 设 `testTimeout: 20000`。
- `@jianti/ui`：通用 `DataTable`/`Pager`（所有列表页）；`Stepper`/`RelationGraph`/`OneTimeSecretPanel`（详见 `packages/ui/CLAUDE.md`）；
  从教师端提升的 `src/model/{PriceFields,ProviderAvatar,TemplatePicker,ModelPicker,providerLogos}`（`@lobehub/icons-static-svg` 依赖随之从 teacher 挪到 ui；ui 用结构类型，不 import api-client）。
- `@jianti/domain`：`model/{price,discoveryWarnings}.ts`、`paper/paper-preset-resolve.ts`（`resolvePreset`/`latestPublishedVersion`/`newPaperSettingsFor`：优先 DB 定义、失败回落内置 v1）。
- `@jianti/api-client`：`queries/` 新增 `platformTenants`/`platformUsers`/`platformModels`/`platformBilling`/`platformHealth`/`platformPublicBank`/`platformPaperPresets`/
  `tagCatalog`/`audit`/`schoolMembers`/`schoolOverview`/`schoolBank`/`schoolReports`/`schoolClassTeachers`/`rosterImport`/`paperPresets`/`questionVisibility`（对应 `qk.*`）；
  `useShellSession` 支持 `{ tenantSettings: false }`（运营会话跳过租户设置请求）；一次性初始密码相关的 mutation 一律 `gcTime: 0`。
- `apps/teacher`：题库页「全部/我的/校本/公共」范围切换（`SearchBar` 可选 `scope`）、批量「共享到校本库 / 取消共享」、`OriginBadge` 徽标；组卷 / 打印按试卷记录的预设版本渲染
  （`usePaperPresets` 失败立刻回落 v1，不阻断组卷）。
- 生成类型缺字段时先 `make contract`（如后端新增 `isDefault` 会让教师端两处模型配置夹具 `tsc` 报错）。

## 产品介绍页 `landing/`

`frontend/landing/` 是**纯静态**的产品介绍页（`index.html` + `style.css` + `main.js` + `img/*.webp`，无构建、无依赖、无外部字体），不在 pnpm workspace 里。
聚合三个端的入口链接（`/`、`/student/`、`/admin/`）和每个端的截图轮播（左右切换 / 圆点 / 键盘 / 触摸 / 点击放大）。`deploy/web.Dockerfile` 把它拷到 nginx 的 `/html/`，
线上地址是 `https://<域名>/html/`。换截图：直接替换 `img/` 下的 webp（1440×900，同名即可；要新增一张就在 `index.html` 对应轮播里加一个 `<figure class="slide">`，圆点、计数、大图自动生成）。

## 结构与端口

| 包 | 名称 | 使用者 | dev 端口 | 生产 `base` |
|---|---|---|---|---|
| `apps/teacher` | `@jianti/teacher` | 教师 | 5173（根路径） | `/` |
| `apps/student` | `@jianti/student` | 学生 | 5174（`/student/` 下） | `/student/` |
| `apps/admin` | `@jianti/admin` | 平台运营 + 学校管理员 | 5175（`/admin/` 下） | `/admin/` |
| `packages/ui` | `@jianti/ui` | — | — | — |
| `packages/api-client` | `@jianti/api-client` | — | — | — |
| `packages/domain` | `@jianti/domain` | — | — | — |

`base` 必须是绝对路径且带尾斜杠（`/student/`，不是 `/student` 或 `./`）——产物里的资源 URL 要与 nginx 的
`try_files` 回退路径对齐，相对路径在深层路由刷新时会按当前 URL 解析出错误的资源地址。dev server 入口也带前缀
（如 `http://localhost:5174/student/`），裸 `/` 会 404。

后端 API 在 8000（`make api` 本地开发）/ 经 Nginx 的 `/api`（容器，见 `deploy/`）。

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
| 数据层 | TanStack Query（由 `@jianti/api-client` 统一 re-export `QueryClientProvider`/`createQueryClient`） |
| 状态 | Query 缓存 + Context + useState/useReducer（不引入 Redux/Zustand） |
| 样式 | 手写语义化 CSS，令牌在 `@jianti/ui/styles/tokens.css`；**不引入 Tailwind** |
| 图标 / 公式 / 动效 | `lucide-react` / `katex` / `motion`（仅 `@jianti/ui` 依赖） |
| 测试 | vitest + happy-dom |

## 常用命令

```bash
pnpm install
pnpm lint                        # 必须从 frontend/ 根跑，不是 pnpm -r lint
pnpm test                        # = pnpm -r test（各包 vitest run）
pnpm build                       # = pnpm -r build（各 app：tsc --noEmit + vite build）
pnpm -r typecheck                # 三个 app 的类型检查（packages 无 typecheck 脚本，用 npx tsc --noEmit）
pnpm --filter @jianti/teacher dev
make contract                    # 仓库根：后端导出 schema → 生成 TS 类型 → tsc 校验
```

**`pnpm lint`，不是 `pnpm -r lint`，也不要给单个包加 `lint` 脚本。** boundaries 插件的 pattern 相对
`boundaries/root-path`（frontend 根）匹配，在子包目录里单独跑 eslint 会让 `apps/*` 一个都匹配不上、
边界规则整体失效；仓库根 `Makefile` 的 `lint-fe` 也是 `cd frontend && pnpm lint`。
（当前 lint 有 warning 无 error；warning 主要是 `react-refresh/only-export-components`。）

## 两条容易踩的规则

1. **业务代码只准判断 `error.code`，禁止匹配 `error.detail` 文案**（旧系统用中文错误消息做正则是要消灭的技术债）。
2. **类型不手写**：全部从 `@jianti/api-client` 引（生成自后端 OpenAPI），`git diff --exit-code frontend/packages/api-client/`
   （`make contract-check`）卡契约漂移。`@jianti/domain` 里少数手写联合类型（如 `QuestionType`）需与后端手动对齐。

## 视觉与样式约定（09b/09c）

- 红圈（朱红）只表示「需要老师处理」；学生端不用朱红（用天青 + `--act-*` 操作色）。
- 现役样式只引用令牌，字号 ≥ 12px、字重 ≤ 600、无渐变；例外是卷面打印样式 `paper-sheet.css`（印刷内容）。
- 全站不使用原生 `<select>` 与 `window.prompt/confirm/alert`，用 `@jianti/ui` 的 `Select`/`Dialog`/`ConfirmDialog`/
  `PromptDialog`；根 `eslint.config` 有拦截规则。
- 动效只用 `m.*`（`LazyMotion strict`），见 `packages/ui/CLAUDE.md`。
- 三个应用主内容滚动容器统一是 `<main class="app-main">`（`AppShell` 内部）。

## 边界与约束

- `tmp-bench-out/` 只在 `packages/domain/.gitignore` 里，是 `scripts/run-path-a.ts` 基准输出目录的约定名（输出目录由命令行参数给定）。
- 只改 `frontend/` 的任务不要碰 `backend/`、`deploy/`；契约变动走 `make contract`。

## 相关文档

- `docs/rebuild/00-ROADMAP.md`（决策与阶段验收门）、`09`/`09b`/`09c`（骨架、视觉、组件）、`10`~`13`（各业务端）、`14`（B 端）
- 各包 `CLAUDE.md`：`apps/{teacher,student,admin}/`、`packages/{ui,api-client,domain}/`
