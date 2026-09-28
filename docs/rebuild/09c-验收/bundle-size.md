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
