// @vitest-environment happy-dom
/** 运营用户列表：每行的「重置密码」按钮接到「自定义新密码（输入两次）」流程（用户 id 与新密码进请求）。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiClient from "@jianti/api-client";
import type { PlatformUser } from "@jianti/api-client";
import {
  $body, clickEl, createUiMount, dialogByTitle, fillPasswordDialog, flushMotion, type UiMounted,
} from "@jianti/ui/test-utils";

const h = vi.hoisted(() => ({
  usePlatformUsers: vi.fn(),
  usePlatformTenants: vi.fn(),
  useDisablePlatformUser: vi.fn(),
  useEnablePlatformUser: vi.fn(),
  useUpdatePlatformUser: vi.fn(),
  usePlatformResetPassword: vi.fn(),
}));

vi.mock("@jianti/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiClient>();
  return { ...actual, ...h };
});

import { PlatformUsersView } from "./PlatformUsersView";

const USERS: PlatformUser[] = [
  { id: "u-1", casdoorId: "c-1", email: "li@x.cn", displayName: "李老师", pool: "biz", status: "active", createdAt: "2026-09-01T00:00:00Z", memberships: [] },
  { id: "u-2", casdoorId: "c-2", email: "wang@x.cn", displayName: "王老师", pool: "biz", status: "disabled", createdAt: "2026-09-01T00:00:00Z", memberships: [] },
];

let mounted: UiMounted;
let reset: { mutateAsync: ReturnType<typeof vi.fn>; isPending: boolean; reset: ReturnType<typeof vi.fn> };

beforeEach(() => {
  mounted = createUiMount();
  reset = { mutateAsync: vi.fn().mockResolvedValue({ userId: "u-2", initialPassword: null }), isPending: false, reset: vi.fn() };
  h.usePlatformResetPassword.mockReturnValue(reset);
  h.useDisablePlatformUser.mockReturnValue({ mutateAsync: vi.fn(), isPending: false });
  h.useEnablePlatformUser.mockReturnValue({ mutateAsync: vi.fn(), isPending: false });
  h.useUpdatePlatformUser.mockReturnValue({ mutateAsync: vi.fn(), isPending: false });
  h.usePlatformTenants.mockReturnValue({ data: { items: [], pagination: { page: 1, pageSize: 100, total: 0, pageCount: 0 } } });
  h.usePlatformUsers.mockReturnValue({
    data: { items: USERS, pagination: { page: 1, pageSize: 20, total: 2, pageCount: 1 } },
    isPending: false,
    isError: false,
    isPlaceholderData: false,
    refetch: vi.fn(),
  });
});

afterEach(async () => {
  await mounted.unmount();
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("PlatformUsersView 重置密码", () => {
  it("is offered on every row (including disabled users), and the page carries page-shell", async () => {
    await mounted.render(<PlatformUsersView />);
    expect(mounted.container.querySelector(".page-shell.users-page")).not.toBeNull();
    expect(mounted.container.querySelectorAll("[data-reset-password]")).toHaveLength(2);
  });

  it("set the new password twice for the chosen row → done clears the flow", async () => {
    await mounted.render(<PlatformUsersView />);
    await clickEl(mounted.container.querySelector('[data-reset-password="u-2"]'));
    await flushMotion();
    expect(dialogByTitle("重置密码").textContent).toContain("王老师");
    expect(reset.mutateAsync).not.toHaveBeenCalled();

    await fillPasswordDialog("重置密码", { next: "Row-Pass-7", confirm: "Row-Pass-7" });
    expect(reset.mutateAsync).toHaveBeenCalledWith({ id: "u-2", newPassword: "Row-Pass-7" });
    expect(dialogByTitle("重置密码").textContent).toContain("已重置「王老师」的密码");
    expect(document.body.textContent).not.toContain("Row-Pass-7");

    await clickEl($body("[data-password-done]"));
    await flushMotion();
    expect(reset.reset).toHaveBeenCalled();
  });
});
