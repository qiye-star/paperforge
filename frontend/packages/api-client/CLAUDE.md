# @jianti/api-client

后端契约的唯一入口：生成的类型 + 带鉴权的 fetch 封装 + 登录壳。

> **当前状态：`auth/`（05）、`generated/`（06 第三节）、`http.ts`/`errors.ts`/`queries/`
> （[`docs/rebuild/09`](../../../docs/rebuild/09-前端骨架与设计系统.md) 第三、四、五节）均已落地。**
> 三个 app 的登录壳接线方式完全一样（`RequireAuth` 或 admin 自己的 `AdminGate`）。
> `auth/session.ts` 新增 `getSessionApp()`、`auth/storage.ts` 新增 `peekPendingAuthApp()`——
> 都是只加不改的扩展，专门解决 admin 双认证池（`admin`/`admin-ops` 共用同一个回调路由）的
> 问题，教师端/学生端不受影响。`queries/` 目前只有 `tenantSettings.ts`（真用）、`sse.ts`
> （通用 SSE+轮询降级基础设施，08 阶段端点未合并，暂无具体资源绑定）、
> `useShellSession.ts`（AppShell 账号菜单的数据接线，三个 app 共用一份）——具体资源的
> `useQuery`/`useMutation` 留给 10~12 阶段按需添加，对照 `queries/MIGRATION_CHECKLIST.md`。
>
> **后续状态（2026-09-26，docs/rebuild/10 已执行）**：上一段的"`queries/` 目前只有…"已过期。
> 现在还有：`documents.ts`（建卷/列表/列表项/入队）、`documentEvents.ts`（`/documents/{id}/events`
> 的绑定，走下面的 fetch 版 EventSource）、`fetchEventSource.ts`（**R24**：后端只认 `Authorization`
> 头而原生 `EventSource` 发不了头，故用 `apiFetch` 实现的 SSE 读取器）、`queue.ts`（队列总览/暂停/恢复/
> 并发 + 队列 SSE）、`files.ts`（预签名票据 + 表单直传）、`models.ts`、`answerImports.ts`、`tags.ts`
> （按名 get-or-create 的标签写路径）。`qk` 工厂同步扩了 `documentProgress`/`modelProfiles`/
> `answerImport`/`tags`。`tenantSettings.ts` 的 501 兜底已按 10 阶段收敛（仅在 501 时回落）。
>
> **10d（2026-09-27）**：`queries/materials.ts`（共用材料的建/改/拆）；`tags.ts` 增加「AI 建议」标签的采纳/忽略；
> 生成类型里审核组合新增 `diagnostics`、`answerRegions`、`tagSuggestions`、`materials`、`subjectNeedsReview`、`suspicious` 等字段。
>
> **10e（2026-09-27）**：`queries/looseImages.ts`（待绑定图片的绑定 / 忽略 / 撤销，三个 POST 都失效审核组合；
> 状态冲突是 409 `LOOSE_IMAGE_STATUS_CONFLICT`）。新建材料再绑图没有组合端点：先 `createDocumentMaterial`，再
> `bindLooseImage({materialId})`。**10e §八**：`bindLooseImage` 还接受 `{questionIds}`（≥ 2 题由服务端落成共用材料的图），
> 新增 `rebindLooseImage`（已绑定的图原子改绑，同样失效审核组合）。
>
> **10f（2026-09-27）**：`queries/questionMerge.ts`（`optOutQuestionMerge`「不是同一道题 / 拆开」，幂等、带 `idempotent: true`；
> `setQuestionMergeMain`「设为主版本」，不在组里 409 `conflict`）。两个 mutation 都失效 `qk.documents()`（合并组跨文档：本卷与同组
> 其他来源的审核组合）与新增的 `qk.questions()`（题目列表 / 详情的公共前缀）。生成类型里 `QuestionOut` 多了 `sources`/`merge`/`mergeOptOut`，
> 审核组合的题另有 `mergeTarget`；来源类型别名成 `QuestionSourceOut`（生成名带路由前缀，因为题库路由另有一个同名的）。
>
> **11（2026-09-27，`docs/rebuild/11`）**：新增四个查询模块——`queries/bank.ts`（`fetchBankOverview`/`useBankOverview`
> `keepPreviousData`、`fetchApprovedQuestions`、`updateTeacherProfile`，以及公开导出的纯函数 `invalidateBank(queryClient)`：
> 失效 `["bank"]` 前缀，专为脱离 React 渲染也能单测「失效了正确的 key」而抽出，`questionFolders.ts`/`questionBulk.ts`/
> `questionMerge.ts` 都复用它）、`queries/questionFolders.ts`（建/改/删，`PATCH` 的 `parentId` 缺省＝不动、显式 `null`＝移到根，
> 两种情况分别有测试钉住请求体形状）、`queries/questionBulk.ts`（`moveQuestionsToFolder`/`batchDeleteQuestions`，成功后同时
> 失效 `["bank"]` 与 `qk.questions()`，导出可独立单测的 `invalidateBankAndQuestions`）、`queries/variations.ts`（生成/`by-key`
> 查询/采用/放弃；`generateVariations` **刻意不传 `idempotent: true`**——POST 默认不幂等，交给上层状态机自己的幂等键 +
> 轮询兜底重放，而不是走 `http.ts` 的自动重试，故障注入过「误加上会导致 5xx 时一直重试到超时」；`fetchVariationRunByKey`
> 对 404 返回 `null`，其余状态码原样抛出）。`queryMerge.ts` 的两个 mutation 追加失效 `["bank"]`。**摸索出的测试惯例**：本包
> 没有 `react-dom`/`@testing-library/react`，`useXxxMutation` 这层 `useQueryClient()` → `useMutation()` 的胶水本身不单独
> 渲染测试，只测它转发的纯函数（失效逻辑、请求形状）——`bank`/`questionFolders`/`questionBulk`/`variations` 四个模块一致
> 遵循这条先例。
>
> **12（2026-09-28，`docs/rebuild/12`）**：新增三个查询模块——`queries/papers.ts`（组卷 CRUD、`copyPaper`、
> `smartFillPaper` 仍是纯 async 函数不是 hook——调用方自己 `dispatch` 结果，没有需要失效的缓存）、
> `queries/paperFolders.ts`（试卷文件夹建/改/删，与 `questionFolders.ts` 同一套 `parentId` 缺省/显式 `null` 惯例）、
> `queries/paperTemplates.ts`（我的模板 CRUD，重名 409 `duplicate_name`）；`queries/bank.ts::fetchApprovedQuestions`
> 改按 100 个一批分批调用、按首次出现顺序合并去重（R18，组卷页从题库 `?ids=` 交接大量勾选时避免单次请求行过长）；
> `MIGRATION_CHECKLIST.md` 剩余 5 处 `refresh()` 全部打勾。
>
> **13 追加需求「评语模板」**：`queries/commentTemplates.ts`（`fetchCommentTemplates`/`useCommentTemplates(kind)`，
> 建 / 改 / 删三个 mutation；新建按请求体 `kind`、修改按回执 `kind` 失效 `qk.commentTemplates(kind)`，删除失效前缀
> `qk.commentTemplates()`）。

## 结构

```
src/
├─ generated/schema.d.ts   openapi-typescript 生成，不手改
├─ http.ts                 baseURL、token、错误、重试
├─ errors.ts               ApiError + parseApiError（解析后端 RFC7807 信封）
├─ auth/                   PKCE、登录跳转、回调、session、路由守卫、回跳校验
└─ queries/
   ├─ keys.ts               qk 工厂，供三个 app 共用
   ├─ tenantSettings.ts      GET /tenant/settings（501 时落回默认值，见下）
   ├─ sse.ts / useSseWithPollingFallback.ts   通用 SSE+轮询降级基础设施（无具体资源绑定）
   ├─ useShellSession.ts     AppShell 账号菜单的数据接线，三个 app 共用一份
   ├─ queryClient.ts         createQueryClient() 工厂
   └─ MIGRATION_CHECKLIST.md 旧 19 处 router.refresh()/reload() 的迁移对照清单
```

## 类型从 OpenAPI 生成

```bash
make contract    # 仓库根：导出 schema → 生成类型 → tsc 校验
```

`generated/` 下的文件**不手改**。`make contract-check`（仓库根）多一步 `git diff
--exit-code` 卡住漂移；接入真正的 CI 工作流留给 15 阶段（仓库目前没有 `.github/`）。

`src/index.ts` 里 `export type { components, operations, paths } from "./generated/
schema"` 这几行是让 `tsconfig.base.json` 的 `skipLibCheck: true` 不挡住 `make contract`
第三步的 `tsc --noEmit`——没有任何文件 import `generated/schema.d.ts` 时 tsc 根本不检查它。

## 错误模型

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

## 鉴权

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

## 重试

从旧系统 `UploadWorkbench.tsx` 的私有 `fetchWithBackoff` 泛化而来，但判断依据不是写死的状态码
列表：优先看后端 RFC7807 信封里的 `retryable` 字段（`jianti_core.errors.JiantiError.retryable`），
只有解析失败（非 JSON 错误体）时才退回状态码启发式（408/425/429/500/502/503/504——**故意不含
501**，"还没实现"重试没有意义）。尊重 `Retry-After`（秒数或 HTTP-date），指数退避上限 8 秒，
最多 5 次。**只对幂等请求自动重试**（GET/HEAD/PUT/DELETE/OPTIONS 默认幂等，POST/PATCH 需要
显式 `idempotent: true`）。401 的刷新重试是单独一条路径，不占用这个重试预算。

**被 `AbortController` 取消的请求不重试**（11 阶段补的一条，`sendWithRetry` 的 catch 分支最前面判断
`signal?.aborted` 或 `DOMException("AbortError")`，命中就直接 `throw`，不进退避）——取消不是网络故障；
题库检索的 220ms 防抖依赖这一条：换筛选时上一个请求被 abort，不能把它当失败重试一遍。

## 查询层

`qk` 工厂在 `queries/keys.ts`，供三个 app 共用。旧系统 **19 处**（穷举 grep 实测，不是文档估的
"20 处"）`router.refresh()`/`window.location.reload()` 该替换成哪个 `invalidateQueries`，对照表
见 `queries/MIGRATION_CHECKLIST.md`——本阶段只是清单，业务页面本身是 10~12 阶段的范围。

实时数据用 SSE（`/api/documents/{id}/events`、`/api/queue/events`），连续失败 3 次降级为 3 秒
轮询：通用基础设施在 `queries/sse.ts`（`SseWithPollingFallback`，`EventSource` 可注入方便测试），
但 08 阶段那两个真实端点还没合并进来，具体资源的绑定（`useDocumentEvents` 之类）留给用到它们的
阶段。
