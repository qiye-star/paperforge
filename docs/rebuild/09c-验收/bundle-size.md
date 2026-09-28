# 09c Task 16 Step 2：体积对比（规格 11.4）

对比日期：2026-09-28
方法：`main`（临时 detached worktree `.worktrees/09c-size-main`，commit `88e0693`）与
`feature/09c-ui-motion`（`.worktrees/09c-ui`，commit `3f54c5f`）分别 `pnpm --filter @jianti/teacher build`，
用 `gzip -9 -c <file> | wc -c` 对比 `apps/teacher/dist/assets/index-*.js`（教师入口 chunk，排除
`pdf.worker.min-*.js`）。

## 结果

| | 文件 | 原始字节 | gzip 字节 | gzip KB |
|---|---|---:|---:|---:|
| main | `index-Dn6YLbEG.js` | 1,537,503 | 468,599 | 457.62 |
| 09c | `index-DWT3g-Tk.js` | 1,697,664 | 523,304 | 511.04 |

**增量：523,304 − 468,599 = 54,705 字节 ≈ 53.42 KB。**

**超出预算**：规格 11.4 的增量预算是 ≤ 20 KB，实测 53.42 KB，超出约 33 KB。这是本轮 09c（W1+W2 全部组件与
页面改动）合入后的真实数据，不在 Task 16 Part A（本报告）范围内修复——按 brief 要求如实记录，留给控制者
决定是否需要在合并前做进一步分包（例如把题库卡片列表虚拟化依赖、KaTeX 相关的 `ModelUsagePage` chunk 之外
的其它大依赖再拆），或者调整规格里的预算基准。

## motionFeatures 分包确认

09c 侧 `apps/teacher/dist/assets/` 下存在独立的 `motionFeatures-C0uc4U-7.js`（`domMax` 异步分包），
原始 197,121 字节区块中该文件本身 62,631 字节，gzip 19,739 字节（≈19.28 KB）。它未被打进
`index-DWT3g-Tk.js` 入口 chunk，符合规格「动画特性只从 `packages/ui/src/motionFeatures.ts` 异步加载」的
要求。

main 侧构建产物里没有 `motionFeatures-*.js`（该分支尚无 09c 的 motion 改动，符合预期）。

## 临时 worktree

`.worktrees/09c-size-main`（`git worktree add --detach .worktrees/09c-size-main main`）用于本次对比，
构建完成后已按 brief 要求移除：`git worktree remove .worktrees/09c-size-main`。

## 修复：路由懒加载（commit `9e86377`）

### 找出增长来源

方法：`pnpm --filter @jianti/teacher build`（`build.sourcemap: true`）后，用一段不依赖任何新包的 node 脚本读
`dist/assets/index-*.js.map`，按 mappings 把入口 chunk 每一段生成代码的字节数归到它的源文件，再按 npm 包 /
源码目录汇总（原始字节，未压缩）。改前入口 chunk 的前几位：

| 来源 | 原始字节 |
|---|---:|
| `pdfjs-dist`（上传工作台读页数 / 渲染，`@jianti/domain` 的 `OPS` 静态引用，main 已有） | 483,648 |
| `katex`（只有 `MathText` 用，而 `MathText` 只在题库与审核台渲染） | 259,361 |
| `react-dom` / `react-router` / `@tanstack/query-core` | 211,585 / 94,163 / 41,345 |
| `motion-dom` + `framer-motion`（`m.*` 与 `LazyMotion` 本体；`domMax` 已在 `motionFeatures` 里） | 81,134 |
| 审核台源码（`features/review/**`，含 `reviewMachine`） | 约 150,000 |
| 题库源码（`features/bank/**`，含 09c 新增的编辑面板、变式） | 约 70,000 |
| 模型设置（`features/settings/models` + `@lobehub/icons-static-svg`） | 约 55,000 |

结论：09c 的增量主要来自题库（编辑面板、原卷对照）、审核台精修与 motion 本体，都被 `App.tsx` 同步 import 进了入口；
KaTeX 则因为 `MathText.tsx` 顶层 `import "katex/dist/katex.min.css"` 被 Rollup 视为有副作用的模块，即使入口里没人
用 `MathText`，模块连同 KaTeX 也整个留在入口里。

### 改动

1. `apps/teacher/src/App.tsx`：`bank`、`settings/models` 改成与 `settings/usage` 相同的 `lazy:` 路由；审核台仍是
   `ShellLayout` 之外的兄弟路由，`lazy` 交回同一个 `<RequireAuth app="teacher" fallback={<LoginTransition />}><ReviewPage /></RequireAuth>`
   element（鉴权包裹不变）；`REVIEW_ROUTE_PATH` 直接从 `features/review/reviewPaths` 取。首页（上传工作台）保持同步。
2. `packages/ui/package.json`：`"sideEffects": ["**/*.css"]`，让没被用到的 `MathText` 连同 KaTeX 从入口里摇掉。
   CSS 仍全部保留（改前后 CSS 总字节一致，只是 KaTeX 与两页的样式分到了异步 CSS chunk）。
3. `models.css` 里三条通用规则（`.field-error` 的行高、`.field-hint`、`.field-hint.warn`）原来随入口全局生效，
   `Dialog` 与题库编辑面板也在用；模型设置页懒加载后挪进 `components/dialog.css`，外观不变。

### 复测（与上文同一方法：`gzip -9 -c <file> | wc -c`，入口 `index-*.js`，排除 `pdf.worker.min-*.js`）

| | 文件 | 原始字节 | gzip 字节 | gzip KB | 相对 main |
|---|---|---:|---:|---:|---:|
| main（上文基线） | `index-Dn6YLbEG.js` | 1,537,503 | 468,599 | 457.62 | — |
| 09c 改前 | `index-DWT3g-Tk.js` | 1,697,664 | 523,304 | 511.04 | +53.42 KB |
| 09c 改后 | `index-sOlAOAzR.js` | 1,103,729 | 346,398 | 338.28 | **−119.35 KB** |

**通过规格 11.4**（预算：≤ 477.62 KB）。新拆出的异步 chunk（vite 报告的 gzip）：`ReviewPage` 51.32 KB、
`MathText`（KaTeX，题库与审核台共用）79.71 KB、`BankPage` 27.22 KB、`ModelSettingsPage` 22.04 KB；`motionFeatures`
19.86 KB 与 `ModelUsagePage` 116.42 KB 照旧独立。

剩下的大头是 `pdfjs-dist`（约 48 万原始字节），它在 main 里就在入口：`@jianti/domain` 的 `pdf/extractImages.ts`
静态 `import { OPS } from "pdfjs-dist"`，使 `pipelineIo.ts` 里的 `await import("pdfjs-dist")` 分不出包。
不属于 09c 增量，本次不动。
