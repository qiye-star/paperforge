// shellHues.ts —— 09c §2.3（决策 48）：模块 → 模块色。只认教师端的路由；管理端 / 学生端传 AppShell 的 hue 整体定色。
import type { Hue } from "./categoryTones";

const ROUTE_HUES: ReadonlyArray<readonly [prefix: string, hue: Hue]> = [
  ["/papers/new", "violet"],
  ["/papers", "plum"],
  ["/bank", "teal"],
  ["/assignments", "olive"],
  ["/classes", "sky"],
  ["/settings", "slate"],
];

export function defaultHueFor(to: string): Hue {
  if (to === "/") return "blue";
  for (const [prefix, hue] of ROUTE_HUES) {
    if (to === prefix || to.startsWith(`${prefix}/`)) return hue;
  }
  return "blue";
}
