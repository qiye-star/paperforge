// @vitest-environment happy-dom
/**
 * `<RequireAuth>`：整页刷新后先用刷新 cookie 静默恢复，恢复不了才跳 Casdoor（13 阶段真实栈验收发现的缺口）。
 * 与 `useShellSession.react.test.tsx` 同一个例外：场景要求真挂载，所以这里用 react-dom 真渲染。
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const startLogin = vi.fn();
vi.mock("./login", () => ({ startLogin: (...args: unknown[]) => startLogin(...args) }));

import { RequireAuth } from "./guard";
import { __resetSessionForTests } from "./session";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe("RequireAuth", () => {
  let host: HTMLElement;
  let root: Root;

  beforeEach(() => {
    __resetSessionForTests();
    startLogin.mockReset();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    __resetSessionForTests();
  });

  function mount(): void {
    act(() =>
      root.render(
        createElement(RequireAuth, {
          app: "student",
          fallback: createElement("p", null, "正在登录"),
          children: createElement("p", null, "受保护内容"),
        }),
      ),
    );
  }

  it("刷新 cookie 有效：静默恢复，渲染受保护内容，不跳 Casdoor", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url === "/api/auth/refresh"
          ? json({ accessToken: "tok-1", expiresIn: 3600 })
          : json({ user: { id: "u-1", displayName: "student-demo", email: null, pool: "biz" }, tenants: [] }),
      ),
    );

    mount();
    expect(host.textContent).toBe("正在登录");
    await settle();

    expect(host.textContent).toBe("受保护内容");
    expect(startLogin).not.toHaveBeenCalled();
  });

  it("恢复不了（没有 / 过期的 cookie）：跳 Casdoor，带上当前地址", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ code: "unauthenticated", status: 401 }, 401)));
    window.history.replaceState(null, "", "/student/assignments/abc?x=1");

    mount();
    await settle();

    expect(startLogin).toHaveBeenCalledTimes(1);
    expect(startLogin).toHaveBeenCalledWith("student", "/student/assignments/abc?x=1");
    expect(host.textContent).toBe("正在登录");
  });
});
