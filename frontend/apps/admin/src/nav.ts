/**
 * 管理后台的菜单与路由权限表（纯数据 + 纯函数，无 React 组件）。docs/rebuild/14 §一 矩阵：
 * 一个应用两类使用者——平台运营（`jianti-ops` 池，`user.pool === "ops"`）与学校管理员（业务池 school_admin）。
 *
 * **菜单隐藏不是安全措施**：这里的 `audiences` 同时驱动菜单显示与路由级守卫（手输别的身份的地址得到无权限页），
 * 但真正的越权拦截永远在后端。
 */
import type { NavItem } from "@jianti/ui";
import {
  Activity,
  Boxes,
  Building2,
  ChartColumn,
  Gauge,
  KeyRound,
  LayoutDashboard,
  LayoutTemplate,
  Library,
  LibraryBig,
  Receipt,
  ScrollText,
  School,
  Tags,
  Users,
} from "lucide-react";

export type Audience = "ops" | "school";

interface Variant {
  label: string;
  group: string;
}

export interface AdminRouteSpec {
  /** 路由路径（basename `/admin` 之下）。 */
  path: string;
  icon: NavItem["icon"];
  /** 哪些使用者能打开、在菜单里叫什么、归哪个分组。 */
  variants: Readonly<Partial<Record<Audience, Variant>>>;
}

/** 顺序即菜单顺序（同一使用者内按此顺序，相邻同组归一组）。 */
export const ADMIN_ROUTES: readonly AdminRouteSpec[] = [
  { path: "/", icon: LayoutDashboard, variants: { ops: { label: "概览", group: "平台" }, school: { label: "概览", group: "学校" } } },
  { path: "/tenants", icon: Building2, variants: { ops: { label: "租户管理", group: "平台" } } },
  { path: "/users", icon: Users, variants: { ops: { label: "用户管理", group: "平台" }, school: { label: "用户管理（教师）", group: "学校" } } },
  { path: "/classes", icon: School, variants: { school: { label: "班级与学生", group: "学校" } } },
  { path: "/public-bank", icon: LibraryBig, variants: { ops: { label: "公共题库", group: "内容" } } },
  { path: "/school-bank", icon: Library, variants: { school: { label: "校本题库", group: "内容" } } },
  { path: "/tags", icon: Tags, variants: { ops: { label: "标签体系", group: "内容" }, school: { label: "标签体系（本校）", group: "内容" } } },
  { path: "/models", icon: Boxes, variants: { ops: { label: "模型池", group: "资源" } } },
  { path: "/byok", icon: KeyRound, variants: { school: { label: "自带 Key", group: "资源" } } },
  { path: "/quotas", icon: Gauge, variants: { ops: { label: "配额", group: "资源" }, school: { label: "配额（查看）", group: "资源" } } },
  { path: "/billing", icon: Receipt, variants: { ops: { label: "用量与账单", group: "资源" }, school: { label: "用量与账单", group: "资源" } } },
  { path: "/reports", icon: ChartColumn, variants: { school: { label: "作业报表", group: "教学" } } },
  { path: "/health", icon: Activity, variants: { ops: { label: "系统健康", group: "系统" } } },
  { path: "/presets", icon: LayoutTemplate, variants: { ops: { label: "预设模板", group: "系统" } } },
  { path: "/audit", icon: ScrollText, variants: { ops: { label: "审计日志", group: "系统" }, school: { label: "审计日志", group: "系统" } } },
];

/** 这条路由对该使用者可见吗？菜单与路由守卫共用同一个谓词。 */
export function visibleFor(route: AdminRouteSpec, audience: Audience): boolean {
  return route.variants[audience] !== undefined;
}

export function routesFor(audience: Audience): AdminRouteSpec[] {
  return ADMIN_ROUTES.filter((route) => visibleFor(route, audience));
}

export function navItemsFor(audience: Audience): NavItem[] {
  return routesFor(audience).map((route) => {
    const variant = route.variants[audience]!;
    return { to: route.path, label: variant.label, group: variant.group, icon: route.icon };
  });
}

/** 该使用者能不能打开这个路径（不在表里的路径一律不能）。 */
export function canOpen(audience: Audience, path: string): boolean {
  const route = ADMIN_ROUTES.find((candidate) => candidate.path === path);
  return route ? visibleFor(route, audience) : false;
}

export function pageTitle(audience: Audience, path: string): string {
  const route = ADMIN_ROUTES.find((candidate) => candidate.path === path);
  return route?.variants[audience]?.label ?? route?.variants.ops?.label ?? route?.variants.school?.label ?? "";
}

/** 认证池 → 使用者类型：运营池是 ops，其余（业务池）按学校管理员对待，再由角色门拦教师/学生。 */
export function audienceForPool(pool: string | null | undefined): Audience {
  return pool === "ops" ? "ops" : "school";
}
