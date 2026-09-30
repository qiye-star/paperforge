// @vitest-environment happy-dom
/**
 * AdminGate：F5 后依次恢复两个池子再决定去不去 /login；RouteGuard：路由级按使用者类型放行；
 * routes：路径表与菜单表一一对应。
 */
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiClient from "@jianti/api-client";
import { createUiMount, flushMotion, type UiMounted } from "@jianti/ui/test-utils";

import { AdminGate } from "./auth/AdminGate";
import { ADMIN_ROUTES } from "./nav";
import { RouteGuard } from "./RouteGuard";
import { PAGE_LOADERS } from "./routes";

const api = vi.hoisted(() => ({
  current: null as null | { user: { pool: string } },
  listeners: new Set<(state: unknown) => void>(),
  restoreSession: vi.fn(),
}));

vi.mock("@jianti/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiClient>();
  return {
    ...actual,
    getSession: () => api.current,
    subscribeSession: (listener: (state: unknown) => void) => {
      api.listeners.add(listener);
      return () => api.listeners.delete(listener);
    },
    restoreSession: (app: string) => api.restoreSession(app),
  };
});

function setSession(pool: string | null) {
  api.current = pool ? { user: { pool } } : null;
  for (const listener of api.listeners) listener(api.current);
}

describe("AdminGate", () => {
  let mounted: UiMounted;
  beforeEach(() => {
    mounted = createUiMount();
    api.restoreSession.mockReset();
    setSession(null);
  });
  afterEach(async () => {
    await mounted.unmount();
    document.body.innerHTML = "";
  });

  const tree = (
    <MemoryRouter initialEntries={["/users"]}>
      <Routes>
        <Route path="/login" element={<p id="login">登录页</p>} />
        <Route
          path="*"
          element={
            <AdminGate>
              <p id="protected">受保护</p>
            </AdminGate>
          }
        />
      </Routes>
    </MemoryRouter>
  );

  it("已有会话：直接放行，不恢复", async () => {
    setSession("biz");
    await mounted.render(tree);
    expect(mounted.container.querySelector("#protected")).not.toBeNull();
    expect(api.restoreSession).not.toHaveBeenCalled();
  });

  it("恢复 admin 池成功：不再试 admin-ops、不去登录页", async () => {
    api.restoreSession.mockImplementation(async (app: string) => {
      if (app === "admin") setSession("biz");
      return app === "admin";
    });
    await mounted.render(tree);
    await flushMotion();
    expect(api.restoreSession.mock.calls.map((call) => call[0])).toEqual(["admin"]);
    expect(mounted.container.querySelector("#login")).toBeNull();
  });

  it("admin 恢复失败后再试 admin-ops，成功就不去登录页", async () => {
    api.restoreSession.mockImplementation(async (app: string) => {
      if (app === "admin-ops") setSession("ops");
      return app === "admin-ops";
    });
    await mounted.render(tree);
    await flushMotion();
    expect(api.restoreSession.mock.calls.map((call) => call[0])).toEqual(["admin", "admin-ops"]);
    expect(mounted.container.querySelector("#login")).toBeNull();
  });

  it("两个池子都恢复不了：才去 /login；恢复期间不渲染任何内容", async () => {
    let release: () => void = () => {};
    api.restoreSession.mockImplementation((app: string) =>
      app === "admin" ? new Promise<boolean>((resolve) => (release = () => resolve(false))) : Promise.resolve(false),
    );
    await mounted.render(tree);
    expect(mounted.container.querySelector("#login")).toBeNull();
    expect(mounted.container.querySelector("#protected")).toBeNull();
    release();
    await flushMotion();
    expect(api.restoreSession.mock.calls.map((call) => call[0])).toEqual(["admin", "admin-ops"]);
    expect(mounted.container.querySelector("#login")).not.toBeNull();
  });
});

describe("RouteGuard（路由级守卫）", () => {
  let mounted: UiMounted;
  beforeEach(() => {
    mounted = createUiMount();
  });
  afterEach(async () => {
    await mounted.unmount();
    document.body.innerHTML = "";
  });

  async function open(pool: string, path: string) {
    setSession(pool);
    await mounted.render(
      <MemoryRouter>
        <RouteGuard path={path}>
          <p id="page">页面本体</p>
        </RouteGuard>
      </MemoryRouter>,
    );
  }

  it("校管手输运营路由：无权限页，不渲染页面", async () => {
    await open("biz", "/health");
    expect(mounted.container.querySelector("#page")).toBeNull();
    expect(mounted.container.querySelector("[data-no-access]")?.textContent).toContain("没有权限");
  });

  it("运营手输校管路由：同样无权限", async () => {
    await open("ops", "/classes");
    expect(mounted.container.querySelector("#page")).toBeNull();
    expect(mounted.container.querySelector("[data-no-access]")).not.toBeNull();
  });

  it("双方共用的路由：都能打开", async () => {
    await open("biz", "/billing");
    expect(mounted.container.querySelector("#page")).not.toBeNull();
    await open("ops", "/billing");
    expect(mounted.container.querySelector("#page")).not.toBeNull();
  });
});

describe("routes", () => {
  it("懒加载路径表与菜单路由表一一对应", () => {
    expect(Object.keys(PAGE_LOADERS).sort()).toEqual(ADMIN_ROUTES.map((route) => route.path).sort());
  });

  it("每个页面模块都有 default 导出", async () => {
    for (const load of Object.values(PAGE_LOADERS)) {
      expect(typeof (await load()).default).toBe("function");
    }
  });
});
