# frontend

「卷匠」前端：pnpm workspace，三个 React SPA（`apps/teacher`、`apps/student`、`apps/admin`）+ 三个共享包
（`packages/ui`、`packages/api-client`、`packages/domain`）。

## 快速开始

需要 Node >= 20 与 pnpm 11。在 Git Bash 中：

```bash
pnpm install
pnpm --filter @jianti/teacher dev    # http://localhost:5173/
pnpm --filter @jianti/student dev    # http://localhost:5174/student/
pnpm --filter @jianti/admin dev      # http://localhost:5175/admin/
```

后端 API 默认在 8000（仓库根 `make api`）。

## 校验

```bash
pnpm lint         # 必须在本目录根执行
pnpm -r typecheck
pnpm test
pnpm build
```

## 更多

架构、依赖方向、约束与各包当前落地范围见 [`CLAUDE.md`](./CLAUDE.md)。
