/**
 * @jianti/ui — 共享组件、全局样式、图标、KaTeX 封装。
 *
 * 不取数：这里不能出现 fetch、TanStack Query 或 @jianti/api-client 的 import，
 * 数据由 app 层通过 props 注入（见 frontend/CLAUDE.md）。
 *
 * docs/rebuild/09 第六节落地：MathText（加了 useMemo）、AppShell（路由 API 换成 React Router，
 * 打印页改布局路由，新增账号菜单）、AccountMenu、useEducationScope、PlaceholderPage。
 *
 * "卷匠"改版落地：ClickSpark/GlareHover/BentoCard/DotGridBackdrop/LoginTransition——参考
 * React Bits 交互手感手写实现，零新增 npm 依赖。
 */

export const JIANTI_UI_PACKAGE_READY = true;

export * from "./AppShell";
export * from "./AccountMenu";
export * from "./BentoCard";
export * from "./ClickSpark";
export * from "./DotGridBackdrop";
export * from "./GlareHover";
export * from "./LoginTransition";
export * from "./MathText";
export * from "./NavItem.types";
export * from "./PlaceholderPage";
export * from "./useEducationScope";
