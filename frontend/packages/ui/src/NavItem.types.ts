import type { ComponentType } from "react";

import type { Hue } from "./categoryTones";

/**
 * `<AppShell>` 侧栏导航项（三个应用各传各的列表）。09c 起 `icon` 改回必填（lucide，18px，描边 1.75），
 * 新增 `hue`：缺省按规格 2.3 的路由表推（shellHues.ts）。按 `group` 分组，相邻且 group 相同的项归一组。
 */
export interface NavItem {
  label: string;
  to: string;
  group?: string;
  icon: ComponentType<{ size?: number; strokeWidth?: number; "aria-hidden"?: boolean | "true" }>;
  hue?: Hue;
  /** 只在「学校」模式下展示。teacherMode 只读，见 AppShell 说明。 */
  schoolOnly?: boolean;
}
