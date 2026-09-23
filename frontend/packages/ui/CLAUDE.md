# @jianti/ui

三个应用共用的展示层：全局样式、布局壳、基础组件。

> 当前状态：骨架。实施见 [`docs/rebuild/09`](../../../docs/rebuild/09-前端骨架与设计系统.md)。

## 结构

```
src/
├─ styles/globals.css   从旧系统 app/globals.css 原样搬运
├─ AppShell.tsx         侧栏布局 + 账号菜单
├─ MathText.tsx         KaTeX 渲染
└─ （按钮、卡片、标签、进度条等）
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

## 从旧代码搬运

| 旧文件 | 改动 |
|---|---|
| `app/globals.css` | 删 Tailwind 那行 |
| `components/MathText.tsx` | **加 `useMemo`**（旧版每次按键都重渲染 KaTeX） |
| `components/AppShell.tsx` | 路由 API 换成 React Router；打印页的「正则自我绕开」改成布局路由；新增账号菜单 |

`next/image` 在旧系统 7 处全部带 `unoptimized`，直接换原生 `img`，不需要 loader。
