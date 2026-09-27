import type { ComponentType } from "react";

/**
 * `<AppShell>` 侧栏导航项。旧系统的 `navigation` 数组是硬编码在 `AppShell.tsx` 里的
 * （教师端专属），新版把它变成 prop——三个 app 各传各的列表，`ui` 不预设任何具体业务导航。
 *
 * 09b 起侧栏只显示文字（docs/rebuild/09b 第四节）：`icon` 改为可选、壳不再渲染；按 `group`
 * 分组，相邻且 `group` 相同的项归一组，没有 `group` 的项不带组标题。
 */
export interface NavItem {
  label: string;
  to: string;
  /** 分组标题（如「备课」「教学」「设置」）。 */
  group?: string;
  /** 09b 起壳不渲染图标，保留字段只为兼容；新代码不要再传。 */
  icon?: ComponentType<{ size?: number; className?: string }>;
  /** 只在"学校"模式下展示（旧系统的 `schoolOnly`），本阶段 teacherMode 只读，见 AppShell 说明。 */
  schoolOnly?: boolean;
}
