# @jianti/admin

管理后台。**一个应用，两类使用者，两个认证池。**

> 当前状态：骨架 + 双认证池登录壳与 AppShell 接线（docs/rebuild/09）。业务页面实施见
> [`docs/rebuild/14`](../../../docs/rebuild/14-B端-运营与学校管理.md)。

## 两类使用者

| | 平台运营 | 学校管理员 |
|---|---|---|
| 认证池 | `jianti-ops`（**关闭自助注册**） | `jianti-biz` |
| 数据范围 | 全平台 | 仅本校 |
| 典型职责 | 租户、模型池、配额、账单、系统健康、公共题库 | 教师、班级、学生名单、校本题库、作业报表 |

登录页（`src/auth/LoginChoice.tsx`）提供两个入口，分别调用 `startLogin("admin", ...)` /
`startLogin("admin-ops", ...)`，带不同的 `organization` 参数发起 OIDC。

## 登录壳（与 teacher/student 的关键区别）

admin **不用** `<RequireAuth>`（那个组件无条件自动跳单一 `app`，admin 需要先让用户选身份）：

- `src/auth/AdminGate.tsx` 替代 `<RequireAuth>`：没有会话时导航到本应用内的 `/login`
  （`<LoginChoice>`），不是自动整页跳 Casdoor。
- 两个登录入口共用同一个 `/admin/auth/callback` 路由（`jianti_adapters/auth/apps.py`：
  "admin 与 admin-ops 共用同一个回调页"），`src/auth/CallbackPage.tsx` 用
  `@jianti/api-client` 新增的 `peekPendingAuthApp(["admin","admin-ops"], state)` 按 URL 的
  `state` 参数反查这次完成的是哪个池子的登录，再传给 `handleAuthCallback`。
- 登出要知道当前会话是从哪个池子登录的，靠 `@jianti/api-client` 新增的 `getSessionApp()`
  （`useShellSession()` 内部已经处理，`ShellLayout.tsx` 不需要关心）。

## 最重要的一条

**菜单隐藏不是安全措施。** 每个端点都必须有服务端校验（`require(action)` 依赖）。前端按角色隐藏菜单只是体验优化。

要写「隐藏菜单对应的端点被直接访问」的越权测试——业务池 token 访问 `/api/platform/*` 必须返回 **404**（不是 403，避免泄露端点存在）。

## 功能区

```
src/features/
├─ tenants/     租户管理（软删除 + 90 天保留）
├─ users/       用户管理
├─ classes/     班级与学生名单（CSV 导入）
├─ bank/        校本题库 / 公共题库 / 标签体系
├─ models/      模型池与自带 Key
├─ quotas/      配额设置与查看
├─ billing/     用量与账单
├─ reports/     作业与考试报表
└─ health/      系统健康（仅运营）
```

## 几个容易做错的地方

- **API Key 永不回显**，接口只返回掩码。要写测试断言响应中不含密文与 IV。
- **公共题只能下架不能删除**（外键 RESTRICT 会挡住，这是对的）。教师引用公共题是**引用而非复制**，公共题被修正时所有引用它的试卷自动受益。
- **预设模板要版本化**，改了不能影响已有试卷的排版。
- CSV 导入保留旧系统的中文表头别名映射（学号/编号/studentno、姓名/name、座号/seat），但解析器用 Python `csv` 模块重写，不要照抄手写的那个。
