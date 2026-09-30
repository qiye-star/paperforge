# @jianti/admin

管理后台。**一个应用，两类使用者，两个认证池。**

> 当前状态：**仍是骨架 + 登录壳**，阶段 14（[`docs/rebuild/14`](../../../docs/rebuild/14-B端-运营与学校管理.md)）未开始。

## 职责

平台运营（租户、模型池、配额、账单、系统健康、公共题库）与学校管理员（教师、班级、学生名单、校本题库、作业报表）。

| | 平台运营 | 学校管理员 |
|---|---|---|
| 认证池 | `jianti-ops`（**关闭自助注册**） | `jianti-biz` |
| 数据范围 | 全平台 | 仅本校 |

## 目录

```
src/
├─ main.tsx              QueryClientProvider（来自 api-client）+ UiProviders
├─ App.tsx               路由：/login（LoginChoice）、/auth/callback；壳内 / 是占位首页，
│                        users/classes/bank/models/quotas/billing/reports/health 全是 <PlaceholderPage>
├─ ShellLayout.tsx       AppShell（teacherContext={false}）
└─ auth/
   ├─ AdminGate.tsx      替代 <RequireAuth>：无会话时导航到本应用 /login，而非自动整页跳 Casdoor
   ├─ LoginChoice.tsx    两个入口：startLogin("admin") / startLogin("admin-ops")
   └─ CallbackPage.tsx   用 peekPendingAuthApp(["admin","admin-ops"], state) 反查这次是哪个池子
```

没有 `src/features/`。本应用**不再声明 `@tanstack/react-query` 依赖**（Provider 从 `@jianti/api-client` 取）；
真正做查询时若直接用 `useQuery`，再加回依赖。

## 常用命令

```bash
pnpm --filter @jianti/admin dev         # http://localhost:5175/admin/
pnpm --filter @jianti/admin typecheck
pnpm --filter @jianti/admin build
```

本应用目前没有 `test` 脚本。

## 边界与约束

- 两个入口共用同一个 `/admin/auth/callback`（后端 `jianti_adapters/auth/apps.py`）；登出需知道会话来自哪个池子，靠
  `getSessionApp()`（`useShellSession()` 内部已处理）。
- **菜单隐藏不是安全措施。** 每个端点必须有服务端 `require(action)` 校验；业务池 token 访问 `/api/platform/*` 必须返回 **404**
  （不是 403），要有越权测试。
- **API Key 永不回显**，只返回掩码；测试断言响应不含密文与 IV。
- **公共题只能下架不能删除**；教师引用公共题是引用而非复制。
- **预设模板要版本化**，改了不能影响已有试卷的排版。
- CSV 导入沿用中文表头别名（学号/编号/studentno、姓名/name、座号/seat），解析走后端 Python `csv`。

## 当前落地范围

登录壳 + AppShell 接线 + 占位导航。阶段 14 计划的功能区：租户、用户、班级与名单（CSV）、校本/公共题库与标签体系、模型池与自带 Key、
配额、用量与账单、作业报表、系统健康（仅运营）——均未创建。

## 相关文档

`docs/rebuild/14-B端-运营与学校管理.md`、`docs/rebuild/05-认证与多租户.md`。
