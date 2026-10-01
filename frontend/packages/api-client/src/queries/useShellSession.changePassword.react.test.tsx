// @vitest-environment happy-dom
/**
 * `useShellSession().onChangePassword`：成功时发 POST /account/change-password；失败时抛 `Error`，
 * `message` 是按错误码映射的中文原因（账号菜单的对话框直接展示它）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";

import { createQueryClient } from "./queryClient";
import { __resetSessionForTests, setSession } from "../auth/session";
import { useShellSession, type ShellSessionResult } from "./useShellSession";

let container: HTMLDivElement;
let root: Root;
let session: ShellSessionResult | null = null;
let changeResponse: () => Response;
let changeCalls: { url: string; body: unknown }[];

function Probe(): null {
  session = useShellSession();
  return null;
}

function harness(client: QueryClient): ReactElement {
  return createElement(QueryClientProvider, { client }, createElement(Probe));
}

function problem(code: string, status: number): Response {
  return new Response(
    JSON.stringify({ type: `https://jianti.app/errors/${code}`, title: code, status, code, detail: "server text", extra: {} }),
    { status, headers: { "content-type": "application/problem+json" } },
  );
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  changeCalls = [];
  changeResponse = () => new Response(JSON.stringify({ changed: true }), { status: 200, headers: { "content-type": "application/json" } });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url.endsWith("/account/change-password")) {
        changeCalls.push({ url, body: JSON.parse(String(init.body)) });
        return changeResponse();
      }
      return new Response(JSON.stringify({ teacherMode: "personal" }), { status: 200, headers: { "content-type": "application/json" } });
    }),
  );
  __resetSessionForTests();
  setSession("teacher", {
    accessToken: "token-a",
    expiresIn: 3600,
    user: { id: "u-1", displayName: "老师", email: null, pool: "business" },
    tenants: [{ tenantId: "tenant-a", tenantName: "A 校", role: "teacher" }],
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  __resetSessionForTests();
  session = null;
});

async function mount() {
  await act(async () => {
    root.render(harness(createQueryClient()));
  });
}

describe("useShellSession().onChangePassword", () => {
  it("posts the current and new password and resolves on success", async () => {
    await mount();
    await act(async () => {
      await session!.onChangePassword({ currentPassword: "old-pass-1", newPassword: "new-pass-1" });
    });
    expect(changeCalls).toEqual([
      { url: "/api/account/change-password", body: { currentPassword: "old-pass-1", newPassword: "new-pass-1" } },
    ]);
  });

  it("rejects with an Error whose message is the Chinese reason for the server's error code", async () => {
    changeResponse = () => problem("current_password_invalid", 422);
    await mount();
    let caught: unknown;
    await act(async () => {
      try {
        await session!.onChangePassword({ currentPassword: "wrong", newPassword: "new-pass-1" });
      } catch (err) {
        caught = err;
      }
    });
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("当前密码不正确");
  });
});
