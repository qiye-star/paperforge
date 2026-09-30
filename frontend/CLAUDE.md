# frontend/

pnpm workspace：3 个 SPA（`apps/*`）+ 3 个共享包（`packages/*`）。产品名「卷匠」，标志「圈题」。

> 注释里的「旧系统 `lib/…`、`components/…`」均指 tag `legacy-nextjs-final`（旧 Next.js 单体已从工作树删除，
> 用 `git show legacy-nextjs-final:<路径>` 查看）。

## 职责

教师、学生、平台/学校管理三端的浏览器前端。类型全部来自后端 OpenAPI，取数走 TanStack Query，
样式由 `@jianti/ui` 的令牌体系统一。

## 当前落地范围（后端/前端阶段 02~13c 已完成，14 未做）

| 应用 | 状态 |
|---|---|
| `apps/teacher` | 业务功能齐：上传、审核、题库（含变式）、组卷/试卷库/打印、班级、作业与批改台、模型配置与用量 |
| `apps/student` | 真实页面：作业、成绩、作答（壳外）、结果、错题本、自主练习、作业交后重练（13c） |
| `apps/admin` | 仍是骨架：双认证池登录壳 + AppShell，业务导航项全是 `PlaceholderPage`（阶段 14 未做） |
| `packages/ui` | 09b 视觉/品牌 + 09c 17 个共用组件、动效、深色模式；卷面打印样式 |
| `packages/api-client` | 生成类型 + `http.ts`/`errors.ts` + `auth/` + `queries/` 全部资源模块 |
| `packages/domain` | 纯逻辑：学段学科、`pdf/` 路径 A 解析、`review/` 框几何、`paper/` 卷面模型、`answer/` 作答辅助 |

各包细节见各自 `CLAUDE.md`；各阶段执行记录在 `docs/rebuild/NN-*.md` 文末。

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

- `docs/rebuild/00-ROADMAP.md`（决策与阶段验收门）、`09`/`09b`/`09c`（骨架、视觉、组件）、`10`~`13`（各业务端）、`14`（B 端，待做）
- 各包 `CLAUDE.md`：`apps/{teacher,student,admin}/`、`packages/{ui,api-client,domain}/`
