import { describe, expect, it } from "vitest";

import { ADMIN_ROUTES, audienceForPool, canOpen, navItemsFor, pageTitle, routesFor, visibleFor } from "./nav";

describe("nav：两套菜单", () => {
  it("运营菜单：精确的条目与顺序", () => {
    expect(navItemsFor("ops").map((item) => [item.to, item.label])).toEqual([
      ["/", "概览"],
      ["/tenants", "租户管理"],
      ["/users", "用户管理"],
      ["/public-bank", "公共题库"],
      ["/tags", "标签体系"],
      ["/models", "模型池"],
      ["/quotas", "配额"],
      ["/billing", "用量与账单"],
      ["/health", "系统健康"],
      ["/presets", "预设模板"],
      ["/audit", "审计日志"],
    ]);
  });

  it("校管菜单：精确的条目与顺序", () => {
    expect(navItemsFor("school").map((item) => [item.to, item.label])).toEqual([
      ["/", "概览"],
      ["/users", "用户管理（教师）"],
      ["/classes", "班级与学生"],
      ["/school-bank", "校本题库"],
      ["/tags", "标签体系（本校）"],
      ["/byok", "自带 Key"],
      ["/quotas", "配额（查看）"],
      ["/billing", "用量与账单"],
      ["/reports", "作业报表"],
      ["/audit", "审计日志"],
    ]);
  });

  it("校管看不到运营专属项，运营看不到校管专属项", () => {
    const school = navItemsFor("school").map((item) => item.to);
    for (const path of ["/tenants", "/public-bank", "/models", "/health", "/presets"]) expect(school).not.toContain(path);
    const ops = navItemsFor("ops").map((item) => item.to);
    for (const path of ["/classes", "/school-bank", "/byok", "/reports"]) expect(ops).not.toContain(path);
  });

  it("每个菜单项都有 group 与 icon，路径不重复", () => {
    for (const audience of ["ops", "school"] as const) {
      const items = navItemsFor(audience);
      expect(items.every((item) => item.group && item.icon)).toBe(true);
      expect(new Set(items.map((item) => item.to)).size).toBe(items.length);
    }
  });

  it("visibleFor / routesFor / canOpen / pageTitle 用同一份数据", () => {
    const health = ADMIN_ROUTES.find((route) => route.path === "/health")!;
    expect(visibleFor(health, "ops")).toBe(true);
    expect(visibleFor(health, "school")).toBe(false);
    expect(routesFor("school").map((route) => route.path)).toEqual(navItemsFor("school").map((item) => item.to));
    expect(canOpen("school", "/health")).toBe(false);
    expect(canOpen("ops", "/health")).toBe(true);
    expect(canOpen("ops", "/nope")).toBe(false);
    expect(pageTitle("school", "/users")).toBe("用户管理（教师）");
    expect(pageTitle("ops", "/users")).toBe("用户管理");
  });

  it("认证池映射使用者类型", () => {
    expect(audienceForPool("ops")).toBe("ops");
    expect(audienceForPool("biz")).toBe("school");
    expect(audienceForPool(undefined)).toBe("school");
  });
});
