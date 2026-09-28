// @vitest-environment happy-dom
/**
 * 学生端角色门：教师 / 学校管理员的单点登录会话登进学生端时，给出「这不是学生账号」的说明与出路，
 * 而不是笼统的「加载失败」。
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { activeRole, isNonStudentRole, NotStudentNotice } from "./roleGate";

const tenants = [
  { id: "t-1", name: "示例一中", role: "teacher" },
  { id: "t-2", name: "示例二中", role: "student" },
];

describe("activeRole / isNonStudentRole", () => {
  it("按当前生效租户取身份，没指定时取第一个", () => {
    expect(activeRole(tenants, "t-2")).toBe("student");
    expect(activeRole(tenants, null)).toBe("teacher");
    expect(activeRole([], null)).toBeNull();
  });

  it("只有明确是非学生身份才拦；会话还没带租户时不拦（交给页面自己的加载态）", () => {
    expect(isNonStudentRole("teacher")).toBe(true);
    expect(isNonStudentRole("school_admin")).toBe(true);
    expect(isNonStudentRole("student")).toBe(false);
    expect(isNonStudentRole(null)).toBe(false);
  });
});

describe("NotStudentNotice", () => {
  let root: Root | null = null;
  let host: HTMLElement | null = null;

  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    root = null;
    host = null;
  });

  it("说明身份并给出退出登录 / 去教师端两条出路", () => {
    host = document.createElement("div");
    document.body.append(host);
    const onLogout = vi.fn();
    root = createRoot(host);
    act(() => root!.render(<NotStudentNotice role="teacher" userName="teacher-demo" onLogout={onLogout} />));

    expect(host.textContent).toContain("这个账号不是学生账号");
    expect(host.textContent).toContain("teacher-demo");
    expect(host.textContent).toContain("教师");
    expect(host.textContent).not.toMatch(/AI/);

    const logout = [...host.querySelectorAll("button")].find((button) => button.textContent === "退出登录");
    act(() => logout!.click());
    expect(onLogout).toHaveBeenCalledTimes(1);
    expect(host.querySelector('a[href="/"]')?.textContent).toBe("去教师端");
  });
});
