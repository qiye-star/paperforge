// @vitest-environment happy-dom
/**
 * 管理后台外壳：两套菜单、运营会话不请求租户设置且账号菜单在无租户时正常渲染、业务池里的教师/学生被角色门挡住。
 */
import { act } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiClient from "@jianti/api-client";
import type { ShellSessionTenant } from "@jianti/api-client";
import { createUiMount, type UiMounted } from "@jianti/ui/test-utils";

import { activeRole, isBlockedFromAdmin, NotAdminNotice } from "./roleGate";
import { ShellLayout } from "./ShellLayout";

const session = vi.hoisted(() => ({
  pool: "biz",
  tenants: [] as ShellSessionTenant[],
  activeTenantId: null as string | null,
  onLogout: vi.fn(),
  useShellSession: vi.fn(),
}));

vi.mock("@jianti/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiClient>();
  return {
    ...actual,
    useShellSession: (options?: unknown) => {
      session.useShellSession(options);
      return {
        user: { displayName: "demo-user", email: null, pool: session.pool },
        tenants: session.tenants,
        activeTenantId: session.activeTenantId,
        onSwitchTenant: vi.fn(),
        onLogout: session.onLogout,
        teacherMode: "personal",
        teacherModeLoading: false,
      };
    },
  };
});

describe("activeRole / isBlockedFromAdmin", () => {
  const tenants: ShellSessionTenant[] = [
    { id: "t-1", name: "一中", role: "school_admin" },
    { id: "t-2", name: "二中", role: "student" },
  ];
  it("按当前生效租户取身份，没指定时取第一个", () => {
    expect(activeRole(tenants, "t-2")).toBe("student");
    expect(activeRole(tenants, null)).toBe("school_admin");
    expect(activeRole([], null)).toBeNull();
  });
  it("挡教师与学生；学校管理员放行；没有身份时不拦", () => {
    expect(isBlockedFromAdmin("teacher")).toBe(true);
    expect(isBlockedFromAdmin("student")).toBe(true);
    expect(isBlockedFromAdmin("school_admin")).toBe(false);
    expect(isBlockedFromAdmin(null)).toBe(false);
  });
});

describe("ShellLayout", () => {
  let mounted: UiMounted;
  beforeEach(() => {
    mounted = createUiMount();
    session.onLogout.mockReset();
    session.useShellSession.mockReset();
  });
  afterEach(async () => {
    await mounted.unmount();
    document.body.innerHTML = "";
  });

  async function renderAs(pool: string, role: string | null) {
    session.pool = pool;
    session.tenants = role ? [{ id: "t-1", name: "示例一中", role }] : [];
    session.activeTenantId = role ? "t-1" : null;
    await mounted.render(
      <MemoryRouter initialEntries={["/"]}>
        <Routes>
          <Route element={<ShellLayout />}>
            <Route path="/" element={<p id="business-page">概览页</p>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
  }
  const navLabels = () => [...document.querySelectorAll("nav a, aside a")].map((a) => a.textContent?.trim());

  it("运营会话：没有租户也正常渲染、跳过租户设置、显示运营菜单", async () => {
    await renderAs("ops", null);
    expect(session.useShellSession).toHaveBeenCalledWith({ tenantSettings: false });
    expect(mounted.container.querySelector("#business-page")).not.toBeNull();
    const labels = navLabels();
    expect(labels).toContain("租户管理");
    expect(labels).toContain("系统健康");
    expect(labels).not.toContain("班级与学生");
  });

  it("学校管理员：校管菜单，页面照常渲染", async () => {
    await renderAs("biz", "school_admin");
    const labels = navLabels();
    expect(labels).toContain("班级与学生");
    expect(labels).toContain("作业报表");
    expect(labels).not.toContain("租户管理");
    expect(mounted.container.querySelector("#business-page")).not.toBeNull();
    expect(mounted.container.querySelector("[data-not-admin]")).toBeNull();
  });

  it.each(["teacher", "student"])("业务池的%s：不渲染页面与菜单，给出说明与退出登录", async (role) => {
    await renderAs("biz", role);
    expect(mounted.container.querySelector("#business-page")).toBeNull();
    const notice = mounted.container.querySelector("[data-not-admin]")!;
    expect(notice.textContent).toContain("这个账号不是管理员账号");
    expect(notice.textContent).toContain("demo-user");
    expect(notice.textContent).not.toMatch(/AI/);
    expect(navLabels()).not.toContain("班级与学生");
    const logout = [...notice.querySelectorAll("button")].find((button) => button.textContent === "退出登录")!;
    await act(async () => logout.click());
    expect(session.onLogout).toHaveBeenCalledTimes(1);
  });

  it("业务池账号一个学校都没有：不给菜单、不渲染页面，显示没有加入学校的说明", async () => {
    await renderAs("biz", null);
    expect(mounted.container.querySelector("#business-page")).toBeNull();
    const notice = mounted.container.querySelector("[data-no-space]")!;
    expect(notice.textContent).toContain("还没有加入任何学校");
    expect(notice.textContent).not.toMatch(/AI/);
    expect(navLabels()).not.toContain("班级与学生");
    const logout = [...notice.querySelectorAll("button")].find((button) => button.textContent === "退出登录")!;
    await act(async () => logout.click());
    expect(session.onLogout).toHaveBeenCalledTimes(1);
  });

  it("运营池的身份不看租户角色（即使误带 teacher 也不拦）", async () => {
    await renderAs("ops", "teacher");
    expect(mounted.container.querySelector("#business-page")).not.toBeNull();
  });
});

describe("NotAdminNotice", () => {
  it("没有用户名时退回「当前账号」；学生回学生端、其他回教师端", async () => {
    const mounted = createUiMount();
    await mounted.render(<NotAdminNotice role="student" userName="" onLogout={() => {}} />);
    expect(mounted.container.textContent).toContain("「当前账号」（学生）");
    expect(mounted.container.querySelector('a[href="/student/"]')).not.toBeNull();
    await mounted.render(<NotAdminNotice role="guest" userName="" onLogout={() => {}} />);
    expect(mounted.container.textContent).toContain("（guest）");
    expect(mounted.container.querySelector('a[href="/teacher/"]')).not.toBeNull();
    await mounted.unmount();
  });
});
