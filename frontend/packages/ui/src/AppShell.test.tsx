// @vitest-environment happy-dom
import { Archive, LayoutDashboard, Library } from "lucide-react";
import { act } from "react";
import { Link, MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppShell } from "./AppShell";
import type { NavItem } from "./NavItem.types";
import { clickEl, createUiMount, flushMotion, type UiMounted } from "./test-utils";
import { resetThemeStoreForTests } from "./useTheme";

const NAV: NavItem[] = [
  { to: "/", label: "工作台", icon: LayoutDashboard },
  { to: "/bank", label: "题库", group: "备课", icon: Library },
  { to: "/papers", label: "卷库", group: "备课", icon: Archive },
  { to: "/classes", label: "班级学生", group: "教学", icon: Archive, schoolOnly: true },
];

const ACCOUNT = { userName: "王老师", email: null, tenants: [], activeTenantId: null, onSwitchTenant: vi.fn(), onLogout: vi.fn(), teacherMode: "personal" };

let view: UiMounted | null = null;
beforeEach(() => {
  localStorage.clear();
  resetThemeStoreForTests();
});
afterEach(async () => {
  await view?.unmount();
  view = null;
});

async function mount(path: string, extra: Partial<React.ComponentProps<typeof AppShell>> = {}) {
  view = createUiMount();
  await view.render(
    <MemoryRouter initialEntries={[path]}>
      <AppShell navItems={NAV} teacherMode="personal" accountMenu={ACCOUNT} {...extra}>
        <p id="page">页面</p>
      </AppShell>
    </MemoryRouter>,
  );
  return view;
}

describe("AppShell（09c）", () => {
  it("导航带图标；当前项 aria-current + 指示块；schoolOnly 在个人模式下隐藏", async () => {
    await mount("/bank");
    const links = [...view!.container.querySelectorAll<HTMLAnchorElement>(".side-nav a")];
    expect(links.map((link) => link.textContent)).toEqual(["工作台", "题库", "卷库"]);
    expect(links.every((link) => link.querySelector("svg"))).toBe(true);
    const current = view!.container.querySelector('.side-nav a[aria-current="page"]')!;
    expect(current.textContent).toBe("题库");
    expect(current.querySelector(".nav-ind")).not.toBeNull();
  });

  it("模块色跟路由：题库 teal、工作台 blue；应用级 hue 覆盖路由", async () => {
    await mount("/bank");
    expect(view!.container.querySelector(".app-frame")?.getAttribute("data-hue")).toBe("teal");
    await view!.unmount();
    await mount("/");
    expect(view!.container.querySelector(".app-frame")?.getAttribute("data-hue")).toBe("blue");
    await view!.unmount();
    await mount("/bank", { hue: "slate" });
    expect(view!.container.querySelector(".app-frame")?.getAttribute("data-hue")).toBe("slate");
  });

  it("光斑层是 .app-frame 的第一个子元素；顶栏与侧栏是磨砂；顶栏有外观按钮", async () => {
    await mount("/");
    const frame = view!.container.querySelector(".app-frame")!;
    expect(frame.firstElementChild?.classList.contains("ambient")).toBe(true);
    expect(view!.container.querySelector(".app-header")?.classList.contains("glass")).toBe(true);
    expect(view!.container.querySelector(".side-panel")?.classList.contains("glass")).toBe(true);
    expect(view!.container.querySelector(".app-header .ui-theme-btn")).not.toBeNull();
  });

  it("收起侧栏：记在本机，刷新后仍收起；按钮文字随状态", async () => {
    await mount("/");
    const toggle = () => view!.container.querySelector<HTMLButtonElement>(".side-toggle")!;
    expect(toggle().textContent).toContain("收起侧栏");
    await clickEl(toggle());
    await flushMotion();
    expect(view!.container.querySelector(".app-frame")?.getAttribute("data-sidebar")).toBe("collapsed");
    expect(localStorage.getItem("jianti.sidebar")).toBe("collapsed");
    await view!.unmount();
    await mount("/");
    expect(view!.container.querySelector(".app-frame")?.getAttribute("data-sidebar")).toBe("collapsed");
    expect(toggle().textContent).toContain("展开侧栏");
  });

  it("收起时键盘焦点进入侧栏会浮出，按钮变成「固定侧栏」", async () => {
    localStorage.setItem("jianti.sidebar", "collapsed");
    await mount("/");
    const link = view!.container.querySelector<HTMLAnchorElement>(".side-nav a")!;
    await act(async () => {
      link.focus();
      link.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    });
    await flushMotion();
    expect(view!.container.querySelector("aside.sidebar")?.classList.contains("peek")).toBe(true);
    expect(view!.container.querySelector(".side-toggle")?.textContent).toContain("固定侧栏");
  });

  it("换页时 .app-main 滚回顶部；同一路径只改查询参数时保持滚动位置", async () => {
    view = createUiMount();
    await view.render(
      <MemoryRouter initialEntries={["/bank"]}>
        <AppShell navItems={NAV} teacherMode="personal" accountMenu={ACCOUNT}>
          <Link id="to-filter" to="/bank?type=single">筛选</Link>
        </AppShell>
      </MemoryRouter>,
    );
    const main = view.container.querySelector<HTMLElement>(".app-main")!;
    main.scrollTop = 480;
    await clickEl(view.container.querySelector<HTMLAnchorElement>("#to-filter")!);
    expect(main.scrollTop).toBe(480);
    const home = [...view.container.querySelectorAll<HTMLAnchorElement>(".side-nav a")].find((link) => link.textContent === "工作台")!;
    await clickEl(home);
    expect(view.container.querySelector('.side-nav a[aria-current="page"]')?.textContent).toBe("工作台");
    expect(main.scrollTop).toBe(0);
  });

  it("管理端 / 学生端（teacherContext=false）不显示教学范围与教学模式", async () => {
    await mount("/", { teacherContext: false });
    expect(view!.container.querySelector(".education-switcher")).toBeNull();
    expect(view!.container.querySelector(".app-header-mode")).toBeNull();
  });
});
