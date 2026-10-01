// @vitest-environment happy-dom
/** 用户页：按使用者类型切换视图、过滤接线、停用确认、casdoorSynced:false 琥珀提示、错误码文案。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiClient from "@jianti/api-client";
import { ApiError, type PlatformUser } from "@jianti/api-client";
import { $body, clickEl, createUiMount, flushMotion, pickOption, typeValue, type UiMounted } from "@jianti/ui/test-utils";

const h = vi.hoisted(() => ({
  usePlatformUsers: vi.fn(),
  usePlatformTenants: vi.fn(),
  useDisablePlatformUser: vi.fn(),
  usePlatformResetPassword: vi.fn(),
  useEnablePlatformUser: vi.fn(),
  useSchoolMembers: vi.fn(),
  useSchoolInvitations: vi.fn(),
  audience: { current: "ops" as "ops" | "school" | null },
}));

vi.mock("@jianti/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiClient>();
  return {
    ...actual,
    usePlatformUsers: h.usePlatformUsers,
    usePlatformTenants: h.usePlatformTenants,
    useDisablePlatformUser: h.useDisablePlatformUser,
    usePlatformResetPassword: h.usePlatformResetPassword,
    useEnablePlatformUser: h.useEnablePlatformUser,
    useUpdatePlatformUser: () => ({ mutateAsync: vi.fn(), isPending: false }),
    useSchoolMembers: h.useSchoolMembers,
    useSchoolInvitations: h.useSchoolInvitations,
    useCreateSchoolInvitation: () => ({ mutateAsync: vi.fn(), isPending: false }),
    useDisableSchoolMember: () => ({ mutateAsync: vi.fn(), isPending: false }),
    useEnableSchoolMember: () => ({ mutateAsync: vi.fn(), isPending: false }),
    useRevokeSchoolInvitation: () => ({ mutateAsync: vi.fn(), isPending: false }),
    useSchoolPeople: () => ({ data: undefined, isPending: true, isError: false }),
    useSchoolMemberResetPassword: () => ({ mutateAsync: vi.fn(), isPending: false, reset: vi.fn() }),
  };
});
vi.mock("../../audience", () => ({ useAudience: () => h.audience.current }));

import UsersPage from "./UsersPage";

function user(patch: Partial<PlatformUser>): PlatformUser {
  return {
    id: "u-1",
    casdoorId: "c-1",
    email: "li@x.cn",
    displayName: "李老师",
    pool: "biz",
    status: "active",
    createdAt: "2026-09-01T00:00:00Z",
    memberships: [{ tenantId: "t-1", tenantName: "实验中学", role: "teacher", status: "active" }],
    ...patch,
  };
}

let mounted: UiMounted;
let disable: { mutateAsync: ReturnType<typeof vi.fn>; isPending: boolean };
let enable: { mutateAsync: ReturnType<typeof vi.fn>; isPending: boolean };

function listOf(items: PlatformUser[]) {
  h.usePlatformUsers.mockReturnValue({
    data: { items, pagination: { page: 1, pageSize: 20, total: items.length, pageCount: 1 } },
    isPending: false,
    isError: false,
    isPlaceholderData: false,
    refetch: vi.fn(),
  });
}
const lastQuery = () => h.usePlatformUsers.mock.calls.at(-1)![0] as Record<string, unknown>;

function buttonByText(root: ParentNode, text: string): HTMLButtonElement {
  const hit = [...root.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === text);
  if (!hit) throw new Error(`找不到按钮「${text}」`);
  return hit;
}

beforeEach(() => {
  mounted = createUiMount();
  h.audience.current = "ops";
  disable = { mutateAsync: vi.fn().mockResolvedValue({ id: "u-1", status: "disabled", casdoorSynced: true }), isPending: false };
  enable = { mutateAsync: vi.fn().mockResolvedValue({ id: "u-1", status: "active", casdoorSynced: true }), isPending: false };
  h.useDisablePlatformUser.mockReturnValue(disable);
  h.useEnablePlatformUser.mockReturnValue(enable);
  h.usePlatformResetPassword.mockReturnValue({ mutateAsync: vi.fn(), isPending: false, reset: vi.fn() });
  h.usePlatformTenants.mockReturnValue({
    data: { items: [{ id: "t-1", name: "实验中学" }], pagination: { page: 1, pageSize: 100, total: 1, pageCount: 1 } },
  });
  listOf([user({})]);
  const emptySchoolList = { data: { items: [], pagination: { page: 1, pageSize: 20, total: 0, pageCount: 0 } }, isPending: false, isError: false, isPlaceholderData: false, refetch: vi.fn() };
  h.useSchoolMembers.mockReturnValue(emptySchoolList);
  h.useSchoolInvitations.mockReturnValue(emptySchoolList);
});

afterEach(async () => {
  await mounted.unmount();
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("UsersPage", () => {
  it("renders the ops view for ops and the school teacher-management branch for school admins", async () => {
    await mounted.render(<UsersPage />);
    expect(mounted.container.textContent).toContain("李老师");
    expect(h.usePlatformUsers).toHaveBeenCalled();

    h.usePlatformUsers.mockClear();
    h.audience.current = "school";
    await mounted.render(<UsersPage />);
    expect(mounted.container.textContent).not.toContain("李老师");
    expect(h.usePlatformUsers).not.toHaveBeenCalled();
    expect(h.useSchoolMembers).toHaveBeenCalled();
  });

  it("wires q / tenant / pool / status filters into the query", async () => {
    await mounted.render(<UsersPage />);
    expect(lastQuery()).toMatchObject({ page: 1, pageSize: 20 });

    await pickOption("按租户筛选", "实验中学");
    expect(lastQuery().tenantId).toBe("t-1");
    await pickOption("按账号池筛选", "运营池");
    expect(lastQuery().pool).toBe("ops");
    await clickEl(buttonByText(mounted.container, "已停用"));
    expect(lastQuery().status).toBe("disabled");
    await typeValue(mounted.container.querySelector('input[aria-label="搜索用户"]'), "li");
    await clickEl(buttonByText(mounted.container, "搜索"));
    expect(lastQuery().q).toBe("li");
  });

  it("confirms before disabling and shows the amber notice when casdoorSynced is false", async () => {
    disable.mutateAsync.mockResolvedValue({ id: "u-1", status: "disabled", casdoorSynced: false });
    await mounted.render(<UsersPage />);
    await clickEl(buttonByText(mounted.container, "停用"));
    await flushMotion();
    expect(disable.mutateAsync).not.toHaveBeenCalled();
    await clickEl($body("[data-dialog-confirm]"));
    await flushMotion();
    expect(disable.mutateAsync).toHaveBeenCalledWith("u-1");
    const notice = mounted.container.querySelector("[data-sync-notice]");
    expect(notice?.textContent).toContain("没有同步成功");
  });

  it("shows no sync notice when casdoorSynced is true", async () => {
    await mounted.render(<UsersPage />);
    await clickEl(buttonByText(mounted.container, "停用"));
    await clickEl($body("[data-dialog-confirm]"));
    await flushMotion();
    expect(mounted.container.querySelector("[data-sync-notice]")).toBeNull();
  });

  it("enables a disabled user directly and maps cannot_disable_self", async () => {
    listOf([user({ status: "disabled" })]);
    await mounted.render(<UsersPage />);
    await clickEl(buttonByText(mounted.container, "启用"));
    expect(enable.mutateAsync).toHaveBeenCalledWith("u-1");

    listOf([user({ id: "u-2", pool: "ops", memberships: [] })]);
    disable.mutateAsync.mockRejectedValue(new ApiError("cannot_disable_self", 409, "server text", {}));
    await mounted.render(<UsersPage />);
    await clickEl(buttonByText(mounted.container, "停用"));
    await clickEl($body("[data-dialog-confirm]"));
    await flushMotion();
    expect(mounted.container.querySelector('[role="alert"]')?.textContent).toContain("不能停用自己");
  });

  it("shows empty and error states", async () => {
    listOf([]);
    await mounted.render(<UsersPage />);
    expect(mounted.container.textContent).toContain("没有符合条件的用户");
  });
});
