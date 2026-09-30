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

## 14-A7：壳、菜单、守卫（2026-09-30）

- `src/nav.ts`：纯数据的菜单/路由权限表（`ADMIN_ROUTES`，每条路由声明 `ops`/`school` 各自的 label 与分组）+ `visibleFor`/
  `navItemsFor`/`canOpen`/`audienceForPool`。菜单与路由守卫共用这一份数据。使用者类型按 `session.user.pool` 判定
  （`ops` → 运营，其余 → 校管）。
- `ShellLayout` 按使用者出两套菜单，调用 `useShellSession({ tenantSettings: false })`（运营会话无租户，不请求
  `/tenant/settings`；账号菜单在 tenants 为空时显示「未加入任何空间」）。`src/roleGate.tsx` 是角色门：业务池里当前租户身份为
  `teacher`/`student` 时不渲染页面与菜单，只给说明与出路。
- `AdminGate`：无会话时先 `restoreSession("admin")` 再 `restoreSession("admin-ops")`（修 F5 掉登录），恢复期间不渲染，
  两个都失败才去 `/login`。
- `src/RouteGuard.tsx`：每个路由 `lazy` 分包并包一层 `<RouteGuard path>`，别的使用者的地址显示「没有权限」页；未知路径是
  「页面不存在」。**这只是体验层，后端逐端点校验。**新增页面 = `nav.ts` 加一条 + `routes.tsx` 的 `PAGE_LOADERS` 加一条（测试断言两表一致）。
- 测试：`vitest` + `happy-dom`（`vitest.config.ts`/`src/test-setup.ts`，同 student），`nav.test.ts`、`roleGate.test.tsx`、`guards.test.tsx`。
- 表格分页用 `@jianti/ui` 的 `DataTable`/`Pager`。

## 14-FC2：班级与学生（校管，`features/classes/`）

- `ClassesPage`（列表 + 学年/年级/已归档/名称筛选 + 新建）→ `ClassDetailSheet`（编辑/归档、任教教师面板、名册表、手工加人/关联账号）。
- `RosterImportDialog`：模板下载 → 选文件（2MB 预检）→ 自动 `dryRun` 预览（有错显示全部行错误表且无确认键）→ 仅名册/带账号 → 结果。
  带账号的初始密码只在本组件 state 里、显示期间不可 Esc/遮罩/×关闭（只能「我已保存」）、关闭即清空并 `reset()` mutation（`gcTime: 0`）。
  `casdoor_admin_unavailable`（预览或真实导入的 503）会把「带账号」置灰。CSV 生成与下载在 `csvFiles.ts`（BOM、转义、公式防护只作用于用户提供的列，初始密码原样）。
- `ClassTeachersDialog`：`PUT /school/classes/{id}/teachers`，候选来自 `GET /school/members?role=teacher`（`useSchoolTeacherOptions`），当前任教从成员的 `classes[]` 反推。
- api-client 新增 `queries/rosterImport.ts`（multipart，真实导入不重试）与 `queries/schoolClassTeachers.ts`。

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

## 14-FD1：公共题库 / 标签体系 / 预设模板（`features/{bank,presets}/`）

- `PublicBankPage`（运营）：「待采纳」= 跨校校本共享池（来源学校仅此页签显示）+ 多选采纳（一次最多 50 道，逐题结果汇总成功/已采纳/失败并把失败码译成中文）；「公共题库」= 公共/已下架 + 引用数 + `PublicQuestionSheet` 修正面板（PATCH 只发改动字段）+ 下架确认 / 重新上架。**没有删除**。
- `TagsPage`：同一路径按使用者切换——运营 `/platform/tag-catalog`，校管 `/school/tag-catalog` 合并视图（平台标签「平台标签」锁、只读）。树编辑器 `TagCatalogEditor`（新增下级/同级、改名、上移下移用 `sortOrder` 重排、移到…、停用/恢复、未使用才可删除）；`tag_in_use` 提示条给「改为停用」。纯逻辑在 `tagsModel.ts`。
- `PresetsPage`（运营）：按预设键分组的版本列表；`PresetEditorSheet` 的样式区是**按定义形状生成的通用键值编辑**（数字/开关/文本，新增样式字段无需改前端），提交前本地校验，服务端 422 的 `extra.errors` 原样列出；发布/停用有确认（发布只影响新建试卷；`preset_last_published` 映射为中文）。
- api-client：`queries/{platformPublicBank,tagCatalog,platformPaperPresets}.ts`（`tagCatalog` 用 `scope` 参数同时服务运营与校管；预设写操作同时失效教师端 `["paper-presets"]`）。
