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
 *
 * docs/rebuild/09c（组件动效与深色模式）T1：令牌第二版（浅色 / 深色 / 打印）与外观偏好运行时
 * （storage / theme / useTheme），Brand.tsx 改为读令牌而非写死颜色。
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
export * from "./storage";
export * from "./teacherMode";
export * from "./theme";
export * from "./useEducationScope";
export * from "./useTheme";

// docs/rebuild/09c（组件、动效与深色模式）：令牌第二版与外观运行时、motion 接入、17 个共用组件。
export * from "./motion";
export * from "./MotionProvider";
export * from "./UiProviders";
export * from "./categoryTones";
export * from "./LoopMark";
export * from "./StatusMark";
export * from "./SegmentedControl";
export * from "./CountUp";
export * from "./Collapse";
export * from "./AnimatedList";
export * from "./Select";
export * from "./Checkbox";
export * from "./Dialog";
export * from "./DialogProvider";
export * from "./Toast";
export * from "./Sheet";
export * from "./FloatingBar";
export * from "./DropOverlay";
export * from "./EmptyState";
export * from "./PageHeader";
export * from "./ThemeToggle";
export * from "./shellHues";
export * from "./DataTable";

// 14-FB2：从教师端设置页提升的模型配置展示件（服务商头像/图标、价格框、模板选择、模型选择）；数据由 app 层注入。
export * from "./model/ProviderAvatar";
export * from "./model/providerLogos";
export * from "./model/PriceFields";
export * from "./model/TemplatePicker";
export * from "./model/ModelPicker";

// 14-F0：来源时间线、分层关系图、一次性密码面板。
export * from "./Stepper";
export * from "./RelationGraph";
export * from "./OneTimeSecretPanel";
export * from "./PasswordDialog";
export * from "./passwordRules";
