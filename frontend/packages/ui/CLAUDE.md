# @jianti/ui

三个应用共用的展示层：全局样式、布局壳、基础组件。

> **当前状态：docs/rebuild/09 已执行。** `AppShell`/`AccountMenu`/`MathText`/
> `useEducationScope`/`PlaceholderPage` 均已落地；按钮/卡片/pill/进度条等直接复用
> `globals.css` 里已有的 `.btn`/`.card`/`.pill`/`.progress` 类，没有另建组件包一层。
>
> **09b（2026-09-27，`docs/rebuild/09b`，决策 44~47）**：视觉改版与品牌「卷匠」。`styles/globals.css` 只剩 `@import`，
> 拆成 `tokens`（令牌 + 旧变量映射）→ `legacy`（现役 TSX 用不到的旧规则与全部打印规则，原样）→ `base` → `shell` →
> `settings` → `bank` → `upload` → `review`；除 `legacy.css` 外**不写死颜色、只引用 `tokens.css`**，字号 ≥ 12px、字重 ≤ 600、
> 无渐变 / 磨砂。新组件 `Brand.tsx`（`BrandMark` 圈题标志、`BrandLockup` 标志 + 字标，字标是思源宋体两字轮廓的 SVG 路径）、
> `QuestionNumber`（红圈题号：朱红圈只表示「需要老师处理」）；`AppShell` 改为顶栏（标志、教学范围、教学模式、账号菜单）
> + 白色分组侧栏（`NavItem.group`，纯文字，`icon` 可选），管理端 / 学生端传 `teacherContext={false}`。
> ClickSpark / GlareHover / BentoCard / DotGridBackdrop 已删除。设计稿是设计画布「卷匠」页。
>
> **12（2026-09-28，`docs/rebuild/12`，R15）**：新增 `styles/paper-sheet.css`，紧跟在 `legacy.css` 之后 `@import`——
> 从 `legacy.css` 逐字节迁出的卷面打印规则（`@page`、两个 `@media print` 块、`.paper-sheet*`/`.paper-notice*`/
> `.paper-question*`/`.paper-print-root`）。**它是印刷内容，不受本节 09b 那几条约束**（不写死颜色、只引用
> `tokens.css`、字号 ≥ 12px、字重 ≤ 600、无渐变/磨砂）——pt 字号、黑色边框照旧系统原样，文件头注释写明这条豁免；
> 组卷工作台/试卷库/打印页的**界面**样式则是新写的 `apps/teacher/src/features/papers/{papers,library,print}.css`
> （只用令牌，遵守 09b 全部约束，不列进上面 `src/` 的结构树——那里只列 `packages/ui/src/styles/` 下的现役 CSS）。答题卡规则
> （`answer-sheet*`）仍留在 `legacy.css`，属 `13` 阶段。
>
> **09c（2026-09-28，`docs/rebuild/09c`）**：组件、动效与深色模式。`tokens.css` 重写为浅色 /
> 深色 / 打印三套同名变量，运行时由 `theme.ts`（偏好读写、`applyStoredTheme()`）+ `useTheme.ts`（外部 store，`useTheme`/
> `useThemeColors`）驱动；本机偏好统一走 `storage.ts` 的 `readPref`/`writePref`（try/catch，失败只在本次会话生效）。新增 17 个
> 共用组件（见下方结构树），全部用 `motion`（MIT，仅新依赖）：`MotionProvider` 包 `LazyMotion strict`，**组件与业务代码只能用
> `m.*`**（`motion.*` 在 strict 模式下直接抛错），动画特性 `domMax` 只从 `motionFeatures.ts` 异步加载，不进入口 chunk。`Select`/
> `Dialog`/`Sheet`/`Toast` 挂载在 `document.body`（`Portal.tsx` + `layerStack.ts` 管叠放层，`useFocusTrap`/`useScrollLock` 管
> 焦点与滚动锁）；`FloatingBar`/`DropOverlay` 不走 portal，需要继承 `.app-frame` 上的 `--side-w`。`LoopMark`/`StatusMark` +
> `categoryTones.ts` 是圈题笔画与状态标记的通用实现。测试基建：`vitest` + `happy-dom`（`vitest.config.ts`/`test-setup.ts`，
> `MotionGlobalConfig.skipAnimations = true`），新增 `@jianti/ui/test-utils` 导出（`createUiMount`/`flushMotion`/`readOptions`/
> `findSelect`/`dialogByTitle`/`queryDialog`/`submitPrompt`/`$body`/`clickEl`/`keyOn`/`typeValue`），portal 出去的组件测试查
> `document`/`$body`，不再用 `mounted.container`。执行记录见 `docs/rebuild/09c` 文末。

## 结构

```
src/
├─ styles/
│  ├─ tokens.css        浅色 / 深色 / 打印三套同名变量（09c）
│  ├─ base.css          + [hidden]、glass、ambient、减少动态/透明度、按钮补齐（09c）
│  ├─ components.css    只有 @import（09c）
│  ├─ components/*.css  每个新组件一份分文件（09c，硬规则见下）
│  ├─ paper-sheet.css   卷面打印规则，从 legacy.css 逐字节迁出，豁免 09b 令牌约束（12，R15）
│  └─ legacy / shell / settings / bank / upload / review（09b §2，现役 TSX 用不到的旧规则原样保留在 legacy.css）
├─ test-setup.ts · vitest.config.ts   happy-dom + MotionGlobalConfig.skipAnimations（09c）
├─ storage.ts · theme.ts · useTheme.ts   偏好读写、主题解析与外部 store（09c）
├─ motion.ts · motionFeatures.ts · MotionProvider.tsx   spring/dur/ease、domMax 异步分包、LazyMotion 包裹（09c）
├─ UiProviders.tsx      Motion + Dialog + Toast 三个 Provider 一次性接线（09c）
├─ Portal.tsx · layerStack.ts · useFocusTrap.ts · useScrollLock.ts   叠放层内部件（09c）
├─ LoopMark.tsx · StatusMark.tsx · categoryTones.ts   圈题笔画、状态标记、题型→色相映射（09c）
├─ SegmentedControl.tsx · CountUp.tsx · Collapse.tsx · AnimatedList.tsx（09c）
├─ Select.tsx · Checkbox.tsx（09c，列表框模式 + portal + 搜索 + 分组）
├─ Dialog.tsx · DialogProvider.tsx · Toast.tsx · ConfirmDialog / PromptDialog（09c）
├─ Sheet.tsx · FloatingBar.tsx · DropOverlay.tsx · EmptyState.tsx · PageHeader.tsx · ThemeToggle.tsx（09c）
├─ *.test.tsx           每个组件一份，与组件同目录
├─ test-utils/{index.ts,mount.tsx,select.ts,dialog.ts}（09c）
├─ AppShell.tsx         顶栏 + 分组侧栏（可收起 64px 图标栏、悬停浮出、固定），渲染 <BrandLockup> + 教学范围选择器 + <AccountMenu> + 导航（navItems prop）
├─ Brand.tsx            BrandMark（圈题）/ BrandLockup（标志 + 字标），颜色改读 --brand-*（09c）
├─ QuestionNumber.tsx   红圈题号，09b §5.1
├─ teacherMode.ts       教学模式中文名
├─ AccountMenu.tsx      账号菜单，纯展示，数据由 app 层注入
├─ MathText.tsx         KaTeX 渲染（加了 useMemo，避免每次按键重渲染）
├─ NavItem.types.ts     <AppShell> 的导航项类型
├─ PlaceholderPage.tsx  三个 app 共用的"骨架阶段"占位页
└─ useEducationScope.tsx 学段/学科偏好（纯 localStorage，见下方"从旧代码搬运"）
```

## globals.css 的搬运

```bash
cp app/globals.css frontend/packages/ui/src/styles/globals.css
# 删掉第一行的 Tailwind 导入，其余原样
```

全文零 Tailwind 工具类、零 CSS Modules、零 CSS-in-JS，**可直接用**。验证：

```bash
grep -nE '@apply|@theme|@layer|@plugin|@utility' src/styles/globals.css   # 应无输出
```

内容：`:root` 15 个 CSS 变量（`--ink` `--paper` `--navy` `--green` 等）、17 个分区、`.app-frame` 布局（208px 侧栏）、`.btn`/`.card`/`.pill` 等组件类、三个 `@media print` 块与 A4 `@page` 规则。

约 30 个 `--paper-*` 变量由组卷的 `PaperSheet` 在 JSX 里计算注入，不在 CSS 里写死。

## 硬规则

- **不取数。** 这里不能出现 `fetch`、TanStack Query 或 `@jianti/api-client` 的 import。数据由 app 层通过 props 注入。
- 只能依赖 `@jianti/domain`。
- 出现第二次跨 app 复制粘贴的组件，就上提到这里。
- **只用 `m.*`，不用 `motion.*`**（09c）。`LazyMotion strict` 下用 `motion.*` 会直接抛错；新动效特性只从 `motionFeatures.ts`
  异步加载 `domMax`，不要在组件顶层静态 import `motion/react` 里的重量级导出。
- **组件样式一件一个文件，放在 `styles/components/`**（09c）；`components.css` 只写 `@import`，不直接放规则。
- **不写死颜色。** 除 `tokens.css` 外，CSS 与 TS/TSX（含 `style={{ … }}`）里不出现 `#rrggbb`/`rgb(`/`rgba(`，只能 `var(--…)`；
  例外仅 `public/favicon.svg` 与 `legacy.css` 里原样保留的旧规则。
- **测试用 `@jianti/ui/test-utils`**（09c）：挂载用 `createUiMount`，动效等待用 `flushMotion`，下拉用 `findSelect`/`readOptions`，
  对话框用 `dialogByTitle`/`queryDialog`/`submitPrompt`；挂在 `document.body` 的组件（`Select` 列表、`Dialog`、`Sheet`、`Toast`）
  查 `document`/`$body`，不要查 `mounted.container`（它们不在被挂载的容器内）。

## 从旧代码搬运

| 旧文件 | 改动 |
|---|---|
| `app/globals.css` | 删 Tailwind 那行 |
| `components/MathText.tsx` | **加 `useMemo`**（旧版每次按键都重渲染 KaTeX） |
| `components/AppShell.tsx` | 路由 API 换成 React Router；打印页的「正则自我绕开」改成布局路由；新增账号菜单 |

`next/image` 在旧系统 7 处全部带 `unoptimized`，直接换原生 `img`，不需要 loader。
