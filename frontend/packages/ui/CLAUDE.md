# @jianti/ui

## 职责

三个应用共用的展示层：全局样式与令牌、布局壳、基础组件、动效与深色模式、卷面打印样式。**不取数**。

## 当前落地范围

- 09b 视觉与品牌「卷匠」：`Brand.tsx`（`BrandMark` 圈题标志、`BrandLockup`）、`QuestionNumber`（红圈题号：朱红圈只表示「需要老师处理」）、
  `AppShell`（顶栏：标志、教学范围、教学模式、账号菜单 + 白色分组侧栏，`NavItem.group`；管理端/学生端传 `teacherContext={false}`）、`AccountMenu`、
  `MathText`（KaTeX，`useMemo`）、`PlaceholderPage`、`useEducationScope`（学段/学科偏好，纯 localStorage）。
- 09c 组件、动效与深色模式：`Select`/`Checkbox`/`Dialog`/`ConfirmDialog`/`PromptDialog`/`DialogProvider`/`Toast`/`Sheet`/`FloatingBar`/
  `DropOverlay`/`EmptyState`/`SkeletonRows`（在 `EmptyState.tsx`）/`PageHeader`/`ThemeToggle`/`SegmentedControl`/`CountUp`/`Collapse`/`AnimatedList`，
  `LoopMark`/`StatusMark` + `categoryTones.ts`，`UiProviders`（Motion + Dialog + Toast 一次接线）。
  主题：`theme.ts` + `useTheme.ts`（外部 store，`useTheme`/`useThemeColors`），本机偏好统一走 `storage.ts` 的 `readPref`/`writePref`（try/catch，失败只在本次会话生效）。
- 12 卷面打印样式 `styles/paper-sheet.css`（`@page`、`@media print`、`.paper-sheet*`/`.paper-notice*`/`.paper-question*`/`.paper-print-root`）。
- 13 学生端操作色令牌 `--act-fill`/`--act-fill-hover`/`--act-ring`；`.ui-pop` 层级 90（高于对话框）。
- `styles/legacy.css` 仅剩名册表/班级空态/规则通过徽标几条规则（`.roster-*`、`.class-list-empty`、`.review-verdict.rules_passed`），
  其余旧规则已确认无引用后删除；迁到各自 feature 样式后可整体删掉。答题卡 `answer-sheet*` 旧规则因无任何页面使用已删。

## 常用命令

```bash
pnpm --filter @jianti/ui test
cd frontend/packages/ui && npx tsc --noEmit
```

本包没有 `lint` 脚本（lint 只能从 `frontend/` 根跑一次）。

## 目录

```
src/
├─ styles/
│  ├─ tokens.css        浅色 / 深色 / 打印三套同名变量（09c）
│  ├─ base.css          + [hidden]、glass、ambient、减少动态/透明度、按钮补齐（09c）
│  ├─ components.css    只有 @import（09c）
│  ├─ components/*.css  每个新组件一份分文件（09c，硬规则见下）
│  ├─ paper-sheet.css   卷面打印规则，豁免 09b 令牌约束（12，R15）
│  ├─ legacy.css        仅剩几条名册/空态规则（见上）
│  └─ shell / settings / bank / upload / review   各页面区样式（09b §2）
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
└─ useEducationScope.tsx 学段/学科偏好（纯 localStorage）
```

## 样式入口

`styles/globals.css` 只有 `@import`：`tokens` → `legacy` → `paper-sheet` → `base` → `components`（再分文件 import `components/*.css`）→
`shell` → `settings` → `bank` → `upload` → `review`。三个应用照旧 `import "@jianti/ui/styles/globals.css"`。
约 30 个 `--paper-*` 变量由组卷的 `PaperSheet` 在 JSX 里计算注入，不在 CSS 里写死。

## 边界与约束

- **不取数。** 这里不能出现 `fetch`、TanStack Query 或 `@jianti/api-client` 的 import。数据由 app 层通过 props 注入。
- 只能依赖 `@jianti/domain`。
- 出现第二次跨 app 复制粘贴的组件，就上提到这里。
- **只用 `m.*`，不用 `motion.*`**（09c）。`LazyMotion strict` 下用 `motion.*` 会直接抛错；新动效特性只从 `motionFeatures.ts`
  异步加载 `domMax`，不要在组件顶层静态 import `motion/react` 里的重量级导出。
- **组件样式一件一个文件，放在 `styles/components/`**（09c）；`components.css` 只写 `@import`，不直接放规则。
- **不写死颜色。** 除 `tokens.css` 外，CSS 与 TS/TSX（含 `style={{ … }}`）里不出现 `#rrggbb`/`rgb(`/`rgba(`，只能 `var(--…)`；
  例外仅 `public/favicon.svg`、`legacy.css` 里保留的旧规则与 `paper-sheet.css`（印刷内容，pt 字号、黑色边框，豁免令牌/12px/字重/无渐变约束）。
- **测试用 `@jianti/ui/test-utils`**（09c）：挂载用 `createUiMount`，动效等待用 `flushMotion`，下拉用 `findSelect`/`readOptions`，
  对话框用 `dialogByTitle`/`queryDialog`/`submitPrompt`；挂在 `document.body` 的组件（`Select` 列表、`Dialog`、`Sheet`、`Toast`）
  查 `document`/`$body`，不要查 `mounted.container`（它们不在被挂载的容器内）。


## 相关文档

`docs/rebuild/09`、`09b`（视觉改版，设计稿为设计画布「卷匠」页）、`09c`（组件动效，含文末执行记录）、`12`（卷面样式，R15）。
