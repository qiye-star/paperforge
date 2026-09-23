/**
 * @jianti/ui — 共享组件、全局样式、图标、KaTeX 封装。
 *
 * 不取数：这里不能出现 fetch、TanStack Query 或 @jianti/api-client 的 import，
 * 数据由 app 层通过 props 注入（见 frontend/CLAUDE.md）。
 *
 * 搬运计划见 docs/rebuild/09 第六节：MathText.tsx（补 useMemo）、AppShell.tsx（路由 API 换掉，
 * 打印页改布局路由，新增账号菜单）。当前是骨架占位。
 */

export const JIANTI_UI_PACKAGE_READY = true;
