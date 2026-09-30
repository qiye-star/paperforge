# @jianti/api-client

## 职责

后端契约的唯一入口：生成的类型 + 带鉴权的 `fetch` 封装 + 登录壳 + 各资源的 TanStack Query 模块。三个 app 共用。

## 当前落地范围

`auth/`（05）、`generated/`（06）、`http.ts`/`errors.ts`、`queries/` 全部资源模块（10~13c）均已落地。

- `auth/`：PKCE 登录、回调、内存 session、`<RequireAuth>` 路由守卫、回跳校验；`getSessionApp()`/`peekPendingAuthApp()`
  服务 admin 双认证池；整页刷新静默恢复（`restoreSession`，先恢复、恢复不了才跳 Casdoor）；带 `idTokenHint` 的登出。
- `queries/` 按资源分文件（`index.ts` 汇总）：`documents`/`documentEvents`/`queue`/`files`/`models`/`answerImports`/`tags`/
  `materials`/`looseImages`/`questionMerge`/`questions`（导入与审核）、`bank`/`questionFolders`/`questionBulk`/`variations`（题库）、
  `papers`/`paperFolders`/`paperTemplates`（组卷）、`classes`/`assignments`/`grading`/`commentTemplates`（教师作业）、
  `studentAssignments`/`mistakes`/`practice`（学生端，含加入码与 13c 重练）、`usage`、`tenantSettings`，
  以及基础设施 `keys.ts`（`qk` 工厂）、`queryClient.ts`、`sse.ts`/`useSseWithPollingFallback.ts`、`fetchEventSource.ts`、
  `useShellSession.ts`（AppShell 账号菜单接线）。

## 常用命令

```bash
pnpm --filter @jianti/api-client test
pnpm --filter @jianti/api-client codegen      # openapi.json -> src/generated/schema.d.ts
cd frontend/packages/api-client && npx tsc --noEmit
make contract                                  # 仓库根：导出 schema + codegen + tsc
```

本包没有 `lint` 脚本（lint 只能从 `frontend/` 根跑一次）。

## 结构

```
src/
├─ generated/schema.d.ts   openapi-typescript 生成，不手改
├─ http.ts                 baseURL、token、错误、重试
├─ errors.ts               ApiError + parseApiError（解析后端 RFC7807 信封）
├─ auth/                   PKCE、登录跳转、回调、session、恢复、路由守卫、回跳校验
└─ queries/                每个资源一个模块 + keys.ts（qk 工厂）+ MIGRATION_CHECKLIST.md
```

## 边界与约束

### 类型从 OpenAPI 生成

```bash
make contract    # 仓库根：导出 schema → 生成类型 → tsc 校验
```

`generated/` 下的文件**不手改**。`make contract-check`（仓库根）多一步 `git diff
--exit-code` 卡住漂移；接入真正的 CI 工作流留给 15 阶段（仓库目前没有 `.github/`）。

`src/index.ts` 里 `export type { components, operations, paths } from "./generated/
schema"` 这几行是让 `tsconfig.base.json` 的 `skipLibCheck: true` 不挡住 `make contract`
第三步的 `tsc --noEmit`——没有任何文件 import `generated/schema.d.ts` 时 tsc 根本不检查它。

### 错误模型

```ts
export class ApiError extends Error {
  constructor(
    readonly code: string,      // 稳定的机器可读标识
    readonly status: number,
    readonly detail: string,    // 中文，给人看
    readonly extra: Record<string, unknown>,
    readonly requestId?: string,
    readonly retryable: boolean = false,   // 后端算出来的"值不值得重试"，http.ts 的重试判断直接读这个
  ) { super(detail); }
}
```

**只暴露 `code` 给业务代码做判断。** 匹配 `detail` 文案是旧系统的老路，明确禁止。

```ts
if (err.code === "review_not_ready") showMissingPages(err.extra.missingPageNumbers);   // 对
if (err.message.includes("缺少")) { /* ... */ }                                        // 错
```

### 鉴权

- access token 存**内存**，不存 localStorage；refresh token 是 httpOnly cookie
- 每个请求带 `Authorization` 与 `X-Tenant-Id`
- 401 自动刷新一次，再 401 跳登录
- **回跳路径必须校验**：只允许站内相对路径，拒绝 `//` 与绝对 URL。逻辑照搬旧系统 `app/chatgpt-auth.ts`（那个文件写好了但从未被引用，是现成的蓝本）
- **各 app 自己的 `/auth/callback` 页面拿到 `handleAuthCallback()` 返回的 returnTo 后，必须用
  路由库的内部导航（如 react-router 的 `useNavigate()`）跳过去，绝不能用
  `window.location.assign()`。** 这是 05 阶段实测踩到的坑：access token 存在内存里（一个模块级
  变量），整页跳转会重新加载全部 JS、把这个变量连同刚建好的会话一起清空——`<RequireAuth>`
  在新页面里看到"未登录"又弹回登录页，表现为「登录成功后又回到登录页」，在浏览器里手点一遍
  就能复现。教师端的 `apps/teacher/src/auth/CallbackPage.tsx` 是踩过坑之后的参考实现。

### 重试

从旧系统 `UploadWorkbench.tsx` 的私有 `fetchWithBackoff` 泛化而来，但判断依据不是写死的状态码
列表：优先看后端 RFC7807 信封里的 `retryable` 字段（`jianti_core.errors.JiantiError.retryable`），
只有解析失败（非 JSON 错误体）时才退回状态码启发式（408/425/429/500/502/503/504——**故意不含
501**，"还没实现"重试没有意义）。尊重 `Retry-After`（秒数或 HTTP-date），指数退避上限 8 秒，
最多 5 次。**只对幂等请求自动重试**（GET/HEAD/PUT/DELETE/OPTIONS 默认幂等，POST/PATCH 需要
显式 `idempotent: true`）。401 的刷新重试是单独一条路径，不占用这个重试预算。

**被 `AbortController` 取消的请求不重试**（11 阶段补的一条，`sendWithRetry` 的 catch 分支最前面判断
`signal?.aborted` 或 `DOMException("AbortError")`，命中就直接 `throw`，不进退避）——取消不是网络故障；
题库检索的 220ms 防抖依赖这一条：换筛选时上一个请求被 abort，不能把它当失败重试一遍。

### 查询层

`qk` 工厂在 `queries/keys.ts`，三个 app 共用。旧系统 19 处 `router.refresh()`/`window.location.reload()` 该替换成哪个
`invalidateQueries`，对照表见 `queries/MIGRATION_CHECKLIST.md`（已全部打勾）。

惯例与坑：
- 失效逻辑抽成可独立单测的纯函数（如 `invalidateBank(queryClient)`、`invalidateBankAndQuestions`），本包没有
  `@testing-library/react`，`useXxxMutation` 的胶水不单独渲染测试，只测转发的纯函数（个别 `*.react.test.tsx` 用 `react-dom` 直接挂载）。
- `PATCH` 的 `parentId` 缺省＝不动、显式 `null`＝移到根（`questionFolders.ts`/`paperFolders.ts`），请求体形状有测试钉住。
- `generateVariations` **刻意不传 `idempotent: true`**：交给上层状态机的幂等键 + 轮询兜底，不走 `http.ts` 自动重试；
  `fetchVariationRunByKey` 对 404 返回 `null`。
- `fetchApprovedQuestions` 按 100 个一批分批请求、按首次出现顺序合并去重（配合 nginx `large_client_header_buffers`）。
- 批改类 mutation（`setScore`/`adoptAiScore`/`adoptAllAiScores`/`rejectAiScores`/`updateComment`/`retrySubmissionGrading`/
  `publishAssignment`）的 URL 只带 `submissionId`，调用方需自己带 `assignmentId` 才能对上失效逻辑。
- 上传相关网络错误统一包成 `ApiError("upload_failed")`（`extra.step`/`uploaded`/`key`）。
- 实时数据：文档与队列 SSE 用 `fetchEventSource.ts`（后端只认 `Authorization` 头而原生 `EventSource` 发不了头，故用 `apiFetch`
  实现读取器），连续失败 3 次降级为 3 秒轮询（`sse.ts` 的 `SseWithPollingFallback`，`EventSource` 可注入方便测试）。
- 绑定图片：新建材料再绑图没有组合端点，先 `createDocumentMaterial` 再 `bindLooseImage({materialId})`；`{questionIds}`（≥ 2 题）
  由服务端落成共用材料的图。状态冲突是 409 `LOOSE_IMAGE_STATUS_CONFLICT`。
- `tenantSettings.ts` 仅在 501 时回落默认值（"还没实现"重试没有意义，故重试启发式也不含 501）。

## 相关文档

`docs/rebuild/06`（契约与生成）、`09`（http/errors/queries）、`05`（认证），以及 `10`~`13` 各阶段文末执行记录。
