// @vitest-environment happy-dom
/**
 * 教师端角色门（与学生端对称）：学生账号的单点登录会话登进教师端时，壳里不渲染业务页面，给出「这不是教师账号」的说明与出路；
 * 教师与学校管理员照常进（学校管理员现在就能用教师端的部分页面）。
 */
import { act } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiClient from "@jianti/api-client";
import type { ShellSessionTenant } from "@jianti/api-client";
import { createUiMount, type UiMounted } from "@jianti/ui/test-utils";

import { activeRole, isBlockedFromTeacher, NotTeacherNotice } from "./roleGate";
import { ShellLayout } from "./ShellLayout";

const session = vi.hoisted(() => ({
  tenants: [] as ShellSessionTenant[],
  activeTenantId: null as string | null,
  onLogout: vi.fn(),
}));

vi.mock("@jianti/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiClient>();
  return {
    ...actual,
    useShellSession: () => ({
      user: { displayName: "demo-user", email: null },
      tenants: session.tenants,
      activeTenantId: session.activeTenantId,
      onSwitchTenant: vi.fn(),
      onLogout: session.onLogout,
      teacherMode: "school",
      teacherModeLoading: false,
    }),
  };
});

const tenants: ShellSessionTenant[] = [
  { id: "t-1", name: "示例一中", role: "teacher" },
  { id: "t-2", name: "示例二中", role: "student" },
];

describe("activeRole / isBlockedFromTeacher", () => {
  it("按当前生效租户取身份，没指定时取第一个", () => {
    expect(activeRole(tenants, "t-2")).toBe("student");
    expect(activeRole(tenants, null)).toBe("teacher");
    expect(activeRole([], null)).toBeNull();
  });

  it("只拦学生；教师、学校管理员放行；会话还没带租户时不拦", () => {
    expect(isBlockedFromTeacher("student")).toBe(true);
    expect(isBlockedFromTeacher("teacher")).toBe(false);
    expect(isBlockedFromTeacher("school_admin")).toBe(false);
    expect(isBlockedFromTeacher(null)).toBe(false);
  });
});

describe("ShellLayout 角色门", () => {
  let mounted: UiMounted;

  beforeEach(() => {
    mounted = createUiMount();
    session.onLogout.mockReset();
  });
  afterEach(async () => {
    await mounted.unmount();
    document.body.innerHTML = "";
  });

  async function renderAs(role: string) {
    session.tenants = [{ id: "t-1", name: "示例一中", role }];
    session.activeTenantId = "t-1";
    await mounted.render(
      <MemoryRouter initialEntries={["/bank"]}>
        <Routes>
          <Route element={<ShellLayout />}>
            <Route path="/bank" element={<p id="business-page">题库页</p>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
  }

  it("教师：照常渲染业务页面", async () => {
    await renderAs("teacher");
    expect(mounted.container.querySelector("#business-page")).not.toBeNull();
    expect(mounted.container.querySelector("[data-not-teacher]")).toBeNull();
  });

  it("学校管理员：照常渲染业务页面（只拦学生）", async () => {
    await renderAs("school_admin");
    expect(mounted.container.querySelector("#business-page")).not.toBeNull();
    expect(mounted.container.querySelector("[data-not-teacher]")).toBeNull();
  });

  it("学生：不渲染业务页面，说明登录的是谁、什么身份，给出退出登录 / 去学生端", async () => {
    await renderAs("student");
    expect(mounted.container.querySelector("#business-page")).toBeNull();
    const notice = mounted.container.querySelector("[data-not-teacher]")!;
    expect(notice.textContent).toContain("这个账号不是教师账号");
    expect(notice.textContent).toContain("demo-user");
    expect(notice.textContent).toContain("学生");
    expect(notice.textContent).not.toMatch(/AI/);
    const logout = [...notice.querySelectorAll("button")].find((button) => button.textContent === "退出登录")!;
    await act(async () => logout.click());
    expect(session.onLogout).toHaveBeenCalledTimes(1);
    expect(notice.querySelector('a[href="/student/"]')?.textContent).toBe("去学生端");
  });
});

describe("NotTeacherNotice", () => {
  it("没有用户名时退回「当前账号」，未知身份原样显示", async () => {
    const mounted = createUiMount();
    await mounted.render(<NotTeacherNotice role="guest" userName="" onLogout={() => {}} />);
    expect(mounted.container.textContent).toContain("「当前账号」（guest）");
    await mounted.unmount();
  });
});
