import type { ComponentType } from "react";

/**
 * `<AppShell>` 侧栏导航项。旧系统的 `navigation` 数组是硬编码在 `AppShell.tsx` 里的
 * （教师端专属），新版把它变成 prop——三个 app 各传各的列表，`ui` 不预设任何具体业务导航。
 *
 * `icon` 按结构类型定义（只要求接受 `size`/`className` 的组件），不直接绑 `lucide-react` 的
 * 具体类型，调用方传什么图标库的组件都行。
 */
export interface NavItem {
  label: string;
  to: string;
  icon: ComponentType<{ size?: number; className?: string }>;
  /** 只在"学校"模式下展示（旧系统的 `schoolOnly`），本阶段 teacherMode 只读，见 AppShell 说明。 */
  schoolOnly?: boolean;
}
