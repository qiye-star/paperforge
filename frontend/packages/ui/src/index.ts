/**
 * @jianti/ui — 共享组件、全局样式、图标、KaTeX 封装。
 *
 * 不取数：这里不能出现 fetch、TanStack Query 或 @jianti/api-client 的 import，
 * 数据由 app 层通过 props 注入（见 frontend/CLAUDE.md）。
 *
 * docs/rebuild/09 第六节落地：MathText（加了 useMemo）、AppShell（路由 API 换成 React Router，
 * 打印页改布局路由，新增账号菜单）、AccountMenu、useEducationScope、PlaceholderPage。
 *
 * docs/rebuild/09b（视觉改版与品牌）：BrandMark / BrandLockup（标志「圈题」与字标）、QuestionNumber（红圈题号）；
 * AppShell 改为顶栏 + 分组侧栏；删掉 ClickSpark / GlareHover / BentoCard / DotGridBackdrop 四个特效组件。
 */

export const JIANTI_UI_PACKAGE_READY = true;

export * from "./AppShell";
export * from "./AccountMenu";
export * from "./Brand";
export * from "./LoginTransition";
export * from "./MathText";
export * from "./NavItem.types";
export * from "./PlaceholderPage";
export * from "./QuestionNumber";
export * from "./teacherMode";
export * from "./useEducationScope";
