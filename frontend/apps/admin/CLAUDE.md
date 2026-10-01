# @jianti/admin

管理后台。**一个应用，两类使用者，两个认证池。**

> 当前状态：15 个页面全部落地，没有占位页（[`docs/rebuild/14`](../../../docs/rebuild/14-B端-运营与学校管理.md)；计划 [`docs/plan/14-B端-运营与学校管理-实施计划.md`](../../../docs/plan/14-B端-运营与学校管理-实施计划.md)）。运营流程已在真实栈验收。

## 职责

平台运营（租户、模型池、配额、账单、系统健康、公共题库）与学校管理员（教师、班级、学生名单、校本题库、作业报表）。

| | 平台运营 | 学校管理员 |
|---|---|---|
| 认证池 | `jianti-ops`（**关闭自助注册**） | `jianti-biz`（租户内角色 `school_admin`） |
| 数据范围 | 全平台（`/platform/*`，`require_ops`） | 仅本校（`/school/*` 等，`require(Action.*)` + `ctx.tenant_id`） |
| 典型职责 | 租户、用户、模型池、配额、账单、健康、公共题库、标签体系、预设、审计 | 教师与邀请、班级与名册、校本题库、自带 Key、报表、本校标签、本校审计 |

使用者类型（`src/audience.ts::useAudience()`，纯函数 `nav.ts::audienceForPool`）按 `session.user.pool` 判定：`ops` → 运营，其余 → 校管；业务池里当前租户身份为
`teacher` / `student` 的会话由 `roleGate.tsx` 拦下（不渲染页面与菜单，只给说明与出路）。

## 路由表（`src/nav.ts::ADMIN_ROUTES` 是唯一数据源）

菜单与路由守卫共用这一份表；basename 为 `/admin`。新增页面 = `nav.ts` 加一条 + `routes.tsx` 的 `PAGE_LOADERS` 加一条（`guards.test.tsx` 断言两表一致、每个页面模块都有 default 导出）。

| 路径 | 运营（分组 · 名称） | 校管（分组 · 名称） | 页面模块 |
|---|---|---|---|
| `/` | 平台 · 概览 | 学校 · 概览 | `features/overview/OverviewPage`（内部按使用者分 `SchoolOverview`） |
| `/tenants` | 平台 · 租户管理 | — | `features/tenants/TenantsPage` |
| `/users` | 平台 · 用户管理 | 学校 · 用户管理（教师） | `features/users/UsersPage` → `PlatformUsersView` / `SchoolUsersView` |
| `/classes` | — | 学校 · 班级与学生 | `features/classes/ClassesPage` |
| `/public-bank` | 内容 · 公共题库 | — | `features/bank/PublicBankPage` |
| `/school-bank` | — | 内容 · 校本题库 | `features/bank/SchoolBankPage` |
| `/tags` | 内容 · 标签体系 | 内容 · 标签体系（本校） | `features/bank/TagsPage`（按使用者选 `/platform/tag-catalog` 或 `/school/tag-catalog`） |
| `/models` | 资源 · 模型池 | — | `features/models/ModelsPage` |
| `/byok` | — | 资源 · 自带 Key | `features/models/ByokPage`（只列 `scope==="tenant"`，复用模型池卡片 / 编辑器） |
| `/quotas` | 资源 · 配额（可编辑） | 资源 · 配额（查看，无任何按钮） | `features/quotas/QuotasPage` |
| `/billing` | 资源 · 用量与账单（全平台） | 资源 · 用量与账单（本校） | `features/billing/BillingPage` |
| `/reports` | — | 教学 · 作业报表 | `features/reports/ReportsPage` |
| `/health` | 系统 · 系统健康 | — | `features/health/HealthPage` |
| `/presets` | 系统 · 预设模板 | — | `features/presets/PresetsPage` |
| `/audit` | 系统 · 审计日志 | 系统 · 审计日志 | `features/audit/AuditPage`（按使用者取数） |

**菜单隐藏不是安全措施。** 每个端点都有服务端校验：运营端点在业务池令牌下一律 **404**（不是 403，避免泄露端点存在），校管端点对教师 / 学生 / 别校一律 404
（`backend/tests/api/test_admin_authz_matrix.py`）。前端路由守卫（`RouteGuard.tsx`：别的使用者的地址显示「没有权限」，未知路径「页面不存在」）只是体验层。

## 登录壳（与 teacher/student 的关键区别）

admin **不用** `<RequireAuth>`（那个组件无条件自动跳单一 `app`，admin 需要先让用户选身份）：

- `src/auth/AdminGate.tsx`：无会话时先 `restoreSession("admin")` 再 `restoreSession("admin-ops")`（F5 静默恢复），恢复期间不渲染，两个都失败才导航到本应用内的 `/login`
  （`src/auth/LoginChoice.tsx`，两个入口分别 `startLogin("admin", …)` / `startLogin("admin-ops", …)`，带不同 `organization` 发起 OIDC）。
- 两个入口共用同一个 `/admin/auth/callback`（`jianti_adapters/auth/apps.py`）；`src/auth/CallbackPage.tsx` 用 `peekPendingAuthApp(["admin","admin-ops"], state)` 反查这次完成的是
  哪个池子的登录，再传给 `handleAuthCallback`。登出靠 `getSessionApp()` 知道会话来自哪个池（`useShellSession()` 内部已处理）。
- `ShellLayout` 调 `useShellSession({ tenantSettings: false })`：运营会话没有租户，不请求 `/tenant/settings`；账号菜单在 tenants 为空时显示「未加入任何空间」。

## 一次性初始密码（硬规则）

创建租户（初始管理员）、邀请教师、名册「带账号」导入都会由后端**一次性**返回 Casdoor 初始密码，服务端不存明文。前端必须：

- 密码只放在对话框组件的 state 里，**不写任何存储、不进 URL、不进日志**；对应 mutation 一律 `gcTime: 0`，关闭 / 卸载时清空 state 并 `reset()`；
- 结果视图常驻「仅显示一次，关闭后无法再次查看」，显示期间对话框 `dismissible={false}` + `hideClose`（Esc / 遮罩 / × 都关不掉，只能点「我已保存，关闭」）；
- 提供复制键；名册导入结果额外提供「下载初始密码」CSV（`classes/csvFiles.ts`：UTF-8 BOM、CRLF、转义；公式防护只作用于学号 / 姓名 / 用户名，初始密码列原样）；
- 密码为 `null`（账号已存在）时提示「账号已存在」，不显示空密码框。

涉及组件：`tenants/CreateTenantDialog`、`users/InviteTeacherDialog`、`classes/RosterImportDialog`、`classes/StudentDialogs` 的 `AddStudentDialog`（填了登录用户名才开通账号并显示一次性初始密码）。改动它们时保持对应的测试（`*.test.tsx`）绿。

建号 / 邀请的一次性初始密码走 `@jianti/ui` 的 `OneTimeSecretPanel` + `useOneTimeSecretGuard`（`CreateTenantDialog`、`InviteTeacherDialog`）。
**重置密码改为管理员自定义**：`users/ResetPasswordFlow`（教师 / 学生）与 `users/PlatformResetPasswordFlow`（运营）都是 `@jianti/ui` 的 `SetPasswordDialog`
（新密码 + 确认新密码，规则见 `@jianti/ui` 的 `passwordRules`，与后端 `password_schemas.py` 一致），请求体 `{newPassword}`，响应不回显密码，
租户详情抽屉的成员行与用户列表每行共用；错误码映射在 `users/passwordErrors.ts` / `schoolErrors.ts`。租户详情抽屉（`tenants/TenantDetailSheet`）另含人员关系图（纯映射 `tenants/peopleGraph.ts`）与最近操作 Stepper；
公共题库的两个详情面板共用 `bank/TraceSections`（纯映射 `bank/traceModel.ts`）。`DataTable` 的 `onRowClick` 行现在可聚焦（回车 / 空格），行内按钮与勾选的点击不触发整行。

## 账号资料与租户模式

- 名册里已关联账号的学生行有「重置密码」（`users/ResetPasswordFlow`）与「绑定 / 改邮箱」（`classes/StudentEmailDialog`，`PUT /school/students/{id}/email`，`email: null` = 解绑回占位邮箱）。
  占位邮箱 `*@student.invalid` 后端不会外露（`account.email` 为 `null` 即"未绑定邮箱"）；用户名规则 `USERNAME_PATTERN` 与后端 `jianti_domains.identity.accounts` 一致。
- 运营用户列表每行「编辑」（`users/EditUserDialog`，`PATCH /platform/users/{id}`，只提交改动的字段；邮箱框留空 = 不改）。错误码映射 `users/profileErrors.ts`。
- 租户详情抽屉「运营模式」分段控件在学校 / 个人之间切换（`PATCH /platform/tenants/{id}` 的 `kind`，页面持有二次确认）；后端同时改 `tenants.kind` 与 `tenant_settings.teacher_mode`，不删任何业务数据。

## 数据层与共享件

- 查询模块在 `@jianti/api-client/queries/`（`platformTenants` `platformUsers` `platformModels` `platformBilling` `platformHealth` `platformPublicBank` `platformPaperPresets`
  `tagCatalog` `audit` `schoolMembers` `schoolOverview` `schoolBank` `schoolReports` `schoolClassTeachers` `rosterImport`…），键在 `qk.*`；类型全部来自 `make contract`，不手写。
  写操作按前缀失效（如 `["platform","tenants"]`、`["school","members"]`）；DELETE 不带 body（用 `apiFetch` 不解析 204）；multipart 名册导入不设 `Content-Type`、真实导入不重试。
- 共享组件在 `@jianti/ui`：`DataTable` / `Pager`（所有列表页）、`Sheet`、`Dialog` / `ConfirmDialog` / `PromptDialog`、`FloatingBar`、`StatusMark`、`SegmentedControl`，
  以及从教师端提升的 `PriceFields` / `ProviderAvatar` / `TemplatePicker` / `ModelPicker`（`src/model/`，数据钩子留在 app 层经 props 注入）；纯逻辑在 `@jianti/domain`
  （`model/price.ts`、`paper/paper-preset-resolve.ts` 等）。
- 错误只按 `error.code`（必要时 `extra.reason`）分支，各页面的 `errorMessages.ts` / `*Errors.ts` 做映射；不匹配 `detail` 文案。
- 状态色：红圈（`StatusMark attention`）只表示「需要运营 / 管理员处理」（不健康、`onExceed=block` 的配额阻断、采纳失败行），系统提示与停用用琥珀，软删除用灰；界面文案不写「AI」。
- 图表用 Recharts，系列色取 `useThemeColors`；热力图 null 格用 SVG `<pattern>` 斜纹（不用渐变）。

页面在 `src/features/*`。本应用**不再声明 `@tanstack/react-query` 依赖**（Provider 从 `@jianti/api-client` 取）；
真正做查询时若直接用 `useQuery`，再加回依赖。

## 边界与约束

- **API Key 永不回显**：模型池编辑器 Key 只写不读，占位为服务端掩码，留空 PATCH 不带 `apiKey`；价格清空发 `null`。
- **公共题只能下架不能删除**（没有删除端点；被引用时外键 RESTRICT）。租户侧按 `question_id` 引用平台租户里的副本，公共题被修正时所有引用它的试卷自动受益。
- **预设模板版本化**：发布只影响新建试卷；样式区由定义形状生成（新增样式字段不需要改前端），提交前本地校验，服务端 422 的 `extra.errors` 逐条列出。
- **成本为 `null` 显示「未定价」，绝不显示 0**；已删除模型的 `deleted:{provider}:{model}` 桶显示「已删除模型」。
- 「显示已删除」关闭时，软删除 / 停用后该行随即从列表消失，详情抽屉一并关闭（有 toast）。
- 已知缺口（租户下拉最多 100 个、`/platform/usage` 不分页、题库卡片无 creator 等）见执行记录的「已知问题」。

## 测试

- `vitest` + `happy-dom`：`vitest.config.ts` 用 `mergeConfig` 合并 `vite.config.ts`（同 `apps/student`），`setupFiles: ["./src/test-setup.ts"]`（`skipAnimations` 关动画，断言「已关闭」前用 `flushMotion()`），
  **`testTimeout: 20000`**——`guards.test.tsx` 会一次性动态 import 全部页面（含 recharts / katex），并行冷启动可能超过默认 5 秒。默认环境是 node，需要 DOM 的测试文件顶部写
  `// @vitest-environment happy-dom`。
- 跑法：`pnpm --filter @jianti/admin test`；全量 `pnpm -r test`；类型 / 构建 `pnpm --filter @jianti/admin build`（含 `tsc --noEmit`）。lint 用根目录 `pnpm lint`。
- 组件挂在 `document.body` 的（`Select` 列表、`Dialog`、`Sheet`、`Toast`）走 portal，测试查 `document` 而不是 `container`。
- dev：`pnpm --filter @jianti/admin dev`，地址 `http://localhost:5175/admin/`（`.claude/launch.json` 的 admin 条目需手动加，见执行记录）。

## 相关文档

`docs/rebuild/14-B端-运营与学校管理.md`、`docs/rebuild/05-认证与多租户.md`。
