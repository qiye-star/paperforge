// @vitest-environment happy-dom
/**
 * 登出回跳（14 阶段真实栈验收）：Casdoor 登出后带 `state=jianti-logout`、没有 code 回到
 * `/admin/auth/callback`。两个池共用这个回调页，登出时没有待处理的登录可反查——不能报「登录失败」，
 * 应直接回登录页。
 */
import { LOGOUT_STATE } from "@jianti/api-client";
import { createUiMount } from "@jianti/ui/test-utils";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { CallbackPage } from "./CallbackPage";

describe("管理后台回调页 · 登出回跳", () => {
  afterEach(() => {
    window.history.replaceState({}, "", "/");
  });

  it("state=登出标记且没有 code → 回登录页，不显示「登录失败」", async () => {
    window.history.replaceState({}, "", `/admin/auth/callback?state=${LOGOUT_STATE}`);
    const mounted = createUiMount();
    await mounted.render(
      <MemoryRouter initialEntries={["/auth/callback"]}>
        <Routes>
          <Route path="auth/callback" element={<CallbackPage />} />
          <Route path="login" element={<p>登录选择页</p>} />
        </Routes>
      </MemoryRouter>,
    );
    expect(mounted.container.textContent).toContain("登录选择页");
    expect(mounted.container.textContent).not.toContain("登录失败");
    mounted.unmount();
  });

  it("其他缺少待处理登录的回调仍然报错", async () => {
    window.history.replaceState({}, "", "/admin/auth/callback?state=other");
    const mounted = createUiMount();
    await mounted.render(
      <MemoryRouter initialEntries={["/auth/callback"]}>
        <Routes>
          <Route path="auth/callback" element={<CallbackPage />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(mounted.container.textContent).toContain("登录失败");
    mounted.unmount();
  });
});
