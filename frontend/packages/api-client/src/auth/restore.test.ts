/**
 * 整页刷新后用 httpOnly 刷新 cookie 静默恢复登录（13 阶段真实栈验收发现的缺口：之前 `<RequireAuth>`
 * 在内存里没有 token 时直接跳 Casdoor，三个端每按一次 F5 都要重新登录）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetSessionForTests, getSession, restoreSession } from "./session";

const ME = {
  user: { id: "u-1", displayName: "student-demo", email: "s@example.com" },
  tenants: [{ tenantId: "t-1", tenantName: "示例一中", role: "student" }],
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("restoreSession", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    __resetSessionForTests();
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    __resetSessionForTests();
  });

  it("刷新 cookie 还有效：换到 token，再取 /auth/me，写入会话", async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/auth/refresh") {
        expect(init?.credentials).toBe("include");
        expect(JSON.parse(String(init?.body))).toEqual({ app: "student" });
        return json({ accessToken: "tok-1", expiresIn: 3600 });
      }
      if (url === "/api/auth/me") {
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer tok-1");
        return json(ME);
      }
      throw new Error(`unexpected ${url}`);
    });

    await expect(restoreSession("student")).resolves.toBe(true);

    const session = getSession();
    expect(session?.accessToken).toBe("tok-1");
    expect(session?.user.displayName).toBe("student-demo");
    expect(session?.tenants).toEqual(ME.tenants);
    expect(session?.activeTenantId).toBe("t-1");
  });

  it("没有 cookie / 已过期：返回 false，不写会话（交给调用方去 Casdoor 登录）", async () => {
    fetchMock.mockResolvedValue(json({ code: "unauthenticated", status: 401 }, 401));

    await expect(restoreSession("teacher")).resolves.toBe(false);
    expect(getSession()).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("断网也返回 false，不抛", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));

    await expect(restoreSession("teacher")).resolves.toBe(false);
    expect(getSession()).toBeNull();
  });

  it("并发调用只发一次刷新（StrictMode 双跑 effect、多个 RequireAuth 同时挂载）", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url === "/api/auth/refresh" ? json({ accessToken: "tok-1", expiresIn: 3600 }) : json(ME),
    );

    const [a, b] = await Promise.all([restoreSession("student"), restoreSession("student")]);

    expect(a).toBe(true);
    expect(b).toBe(true);
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/auth/refresh")).toHaveLength(1);
  });

  it("同一次页面加载失败过就不再重试（避免在 Casdoor 跳转前反复打刷新端点）", async () => {
    fetchMock.mockResolvedValue(json({ code: "unauthenticated", status: 401 }, 401));

    await restoreSession("teacher");
    await restoreSession("teacher");

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
