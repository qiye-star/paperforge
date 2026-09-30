// @vitest-environment happy-dom
/**
 * 退出登录不能卡在 Casdoor 上（13 阶段真实栈验收）：
 * - 登出请求带上当前 access token 作为 `idTokenHint`，Casdoor 才会重定向回本站；
 * - 登出回跳到回调页（`?state=jianti-logout`、没有 code）时回首页，而不是报「登录失败」；
 * - 清会话后，之前那次「静默恢复成功」的缓存失效，<RequireAuth> 才会重新走登录。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleAuthCallback, LOGOUT_STATE } from "./callback";
import { logout } from "./logout";
import { __resetSessionForTests, clearSession, restoreSession, setSession } from "./session";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const USER = { id: "u-1", displayName: "student-demo", email: null, pool: "biz" };

describe("退出登录", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let assign: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    __resetSessionForTests();
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    assign = vi.fn();
    vi.spyOn(window.location, "assign").mockImplementation(assign);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    __resetSessionForTests();
  });

  it("登出前先刷新一次，用刚签发的 access token 作 idTokenHint（内存里的旧令牌可能已不在 Casdoor 令牌表里）", async () => {
    setSession("student", { accessToken: "tok-old", expiresIn: 3600, user: USER, tenants: [] });
    fetchMock
      .mockResolvedValueOnce(json({ accessToken: "tok-fresh", expiresIn: 3600 }))
      .mockResolvedValueOnce(json({ logoutUrl: "https://casdoor.example/api/logout?id_token_hint=tok-fresh" }));

    await logout("student", "/");

    expect(String(fetchMock.mock.calls[0]![0])).toContain("/auth/refresh");
    const body = JSON.parse(String(fetchMock.mock.calls[1]![1]!.body));
    expect(body).toEqual({ app: "student", returnTo: "/", idTokenHint: "tok-fresh" });
    expect(assign).toHaveBeenCalledWith("https://casdoor.example/api/logout?id_token_hint=tok-fresh");
  });

  it("刷新失败（cookie 已失效）→ 不带 hint，后端不给登出地址，只清本地会话回本站，不去 Casdoor", async () => {
    setSession("student", { accessToken: "tok-old", expiresIn: 3600, user: USER, tenants: [] });
    fetchMock
      .mockResolvedValueOnce(json({ code: "unauthenticated" }, 401))
      .mockResolvedValueOnce(json({ logoutUrl: null }));

    await logout("student", "/");

    const body = JSON.parse(String(fetchMock.mock.calls[1]![1]!.body));
    expect(body).toEqual({ app: "student", returnTo: "/" });
    expect(assign).toHaveBeenCalledWith("/");
  });

  it("后端不给登出地址（没有 token）就回本站，不去 Casdoor", async () => {
    fetchMock.mockResolvedValue(json({ logoutUrl: null }));

    await logout("student", "/");

    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]!.body))).toEqual({ app: "student", returnTo: "/" });
    expect(assign).toHaveBeenCalledWith("/");
  });

  it("登出回跳到回调页（只有 state=jianti-logout、没有 code）→ 回首页，不报错", async () => {
    const url = new URL(`http://localhost/student/auth/callback?state=${LOGOUT_STATE}`);

    await expect(handleAuthCallback("student", "/student/auth/callback", url)).resolves.toBe("/");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("其他缺 code 的回调仍然报错", async () => {
    const url = new URL("http://localhost/student/auth/callback?state=something-else");

    await expect(handleAuthCallback("student", "/student/auth/callback", url)).rejects.toThrow("缺少 code");
  });

  it("清会话后，之前的「恢复成功」缓存失效：再恢复会重新打刷新端点", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url === "/api/auth/refresh" ? json({ accessToken: "tok-1", expiresIn: 3600 }) : json({ user: USER, tenants: [] }),
    );
    await expect(restoreSession("student")).resolves.toBe(true);

    clearSession();
    fetchMock.mockResolvedValue(json({ code: "unauthenticated", status: 401 }, 401));

    await expect(restoreSession("student")).resolves.toBe(false);
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/auth/refresh")).toHaveLength(2);
  });
});
