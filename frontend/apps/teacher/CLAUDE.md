# @jianti/teacher

教师工作台。**MVP 的主体**，承载旧系统的全部题库与组卷能力。

> 当前状态：骨架 + 登录壳（`src/auth/`，docs/rebuild/05）+ AppShell 接线
> （`src/ShellLayout.tsx`，docs/rebuild/09）。功能区（`src/features/`）尚未创建，
> 各导航项目前是 `@jianti/ui` 的 `PlaceholderPage`，实施见 `docs/rebuild/10`、`11`、`12`。
>
> **后续状态（2026-09-26，docs/rebuild/10 已执行）**：`src/features/` 已建，含 **upload**（上传工作台，
> 挂在 `/`：拖拽/配对提示/队列视图/并发面板/答案卷导入）与 **review**（审核工作台，挂在
> `/documents/:documentId/review`：双 Context 状态机、连续滚动页面舞台与框选、题目列表/编辑器、
> 双路差异面板、图片资产画廊、就绪提示条与入库门槛）。原首页仪表盘移到 `src/Home.tsx` 并挂在
> `/dashboard`（不在导航里，等 11/12 阶段接真实统计）。**仍是占位**：题库、组卷、班级、作业、
> 设置各页（`PlaceholderPage`）。路由注册与页面结构见 `App.tsx` 与 `src/features/*/index.ts`。

## 登录壳

`src/auth/CallbackPage.tsx` 是 `/auth/callback` 的路由组件，`App.tsx` 用
`createBrowserRouter` 把它跟 `<RequireAuth app="teacher">` 包起来的首页分开注册。
真正的鉴权逻辑在 `@jianti/api-client` 的 `auth/`，这里只是接线——三个 app 的接线方式应该
完全一样，`student`/`admin` 09 阶段落地页面时照抄了这个文件的结构（admin 因为双认证池
多了 `AdminGate`/`LoginChoice`，见 `apps/admin/CLAUDE.md`）。

## AppShell 接线

`src/ShellLayout.tsx` 组合 `@jianti/ui` 的 `<AppShell>` 与 `@jianti/api-client` 的
`useShellSession()`，只持有教师端自己的 `navItems` 数组（照抄旧 `components/AppShell.tsx`
的 `navigation`，图标不变）。账号菜单、教学范围选择器、教师模式展示都在 `<AppShell>`
内部，这里不重复实现。

## 功能区

```
src/features/
├─ upload/    上传工作台：拖拽、批量、并发控制、模型选择    → docs/rebuild/10
├─ review/    审核工作台：页面舞台、框选、题目编辑器        → docs/rebuild/10
├─ bank/      题库：检索、文件夹、智能目录、变式生成        → docs/rebuild/11
├─ papers/    组卷与试卷库、A4 打印                        → docs/rebuild/12
├─ classes/   班级与学生名单                               → docs/rebuild/13
└─ assignments/ 布置作业、批改台、报表                      → docs/rebuild/13
```

## 三个最难的部分

**1. 浏览器 pdf.js 渲染（`upload/`）—— 保留，不要搬到服务端**

这是旧系统一个真正正确的架构决策：渲染成本在教师本机、服务端不解析不可信 PDF、Python 后端因此不需要 PyMuPDF。参数照搬：`scale 1.65`、`toBlob("image/jpeg", 0.9)`。

**必须保留的内存管理技巧**（旧 `UploadWorkbench.tsx` 第 62-63 行）：

```ts
canvas.width = 1; canvas.height = 1;   // 强制释放，否则上百页会打满内存
```

**2. 审核工作台（`review/`）—— 全项目最难改写的组件**

旧 `components/ReviewWorkspace.tsx` 是 935 行、27 个 `useState`、9 个 `useRef` 的单函数。拆成 `PageStage` / `BoxOverlay` / `QuestionEditor` / `AssetGallery` + `useReducer` 状态机。

必须原样保留的交互细节（详见 `docs/rebuild/10` 第 2.3 节）：**百分比坐标系**（bbox 存百分比，与缩放无关）、指针捕获、边界钳制、程序化滚动锁、跨页 region、键盘删除要排除输入框内。

必须修掉的性能 bug：`CropPreview` 的 `useEffect` 依赖 `bbox`，导致拖拽时每帧重新解码整张页面图。

**3. 题库（`bank/`）**

旧 `components/QuestionBank.tsx` 是 718 行、**45 个 `useState`**。拆成至少 4 个组件，检索状态放进 URL（`useSearchParams`），保留 220ms 防抖 + AbortController。

旧的 8 处手写乐观缓存修补改为 `invalidateQueries`，让服务端给权威数字。

## 不做

`.jianti` 共享包（决策 15）、组卷模板工作室的 55 参数调节器（决策 16）、服务端 PDF 导出第一版（决策 14，用浏览器打印）。
