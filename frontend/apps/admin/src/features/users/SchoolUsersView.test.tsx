// @vitest-environment happy-dom
/** 校管教师管理：过滤接线、停用确认（数据归属不变文案）、启用、错误码映射、待接受邀请与撤销。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiClient from "@jianti/api-client";
import { ApiError, type SchoolInvitation, type SchoolMember } from "@jianti/api-client";
import { $body, clickEl, createUiMount, flushMotion, typeValue, type UiMounted } from "@jianti/ui/test-utils";

const h = vi.hoisted(() => ({
  useSchoolMembers: vi.fn(),
  useSchoolInvitations: vi.fn(),
  useCreateSchoolInvitation: vi.fn(),
  useDisableSchoolMember: vi.fn(),
  useEnableSchoolMember: vi.fn(),
  useRevokeSchoolInvitation: vi.fn(),
}));

vi.mock("@jianti/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiClient>();
  return { ...actual, ...h };
});

import { SchoolUsersView } from "./SchoolUsersView";

function member(patch: Partial<SchoolMember>): SchoolMember {
  return {
    userId: "u-1",
    displayName: "李老师",
    email: "li@x.cn",
    role: "teacher",
    status: "active",
    classes: [{ classId: "c-1", name: "高一 1 班", role: "lead", isHead: true }],
    ...patch,
  };
}

function invitation(patch: Partial<SchoolInvitation> = {}): SchoolInvitation {
  return { id: "i-1", email: "new@x.cn", role: "teacher", status: "pending", expiresAt: "2026-10-30T00:00:00Z", createdAt: "2026-09-30T00:00:00Z", ...patch };
}

const page = (items: unknown[]) => ({
  data: { items, pagination: { page: 1, pageSize: 20, total: items.length, pageCount: 1 } },
  isPending: false,
  isError: false,
  isPlaceholderData: false,
  refetch: vi.fn(),
});
const mutation = (result: unknown = {}) => ({ mutateAsync: vi.fn().mockResolvedValue(result), isPending: false, reset: vi.fn() });
const lastMembersQuery = () => h.useSchoolMembers.mock.calls.at(-1)![0] as Record<string, unknown>;

function buttonByText(root: ParentNode, text: string): HTMLButtonElement {
  const hit = [...root.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === text);
  if (!hit) throw new Error(`找不到按钮「${text}」`);
  return hit;
}

let mounted: UiMounted;
let disable: ReturnType<typeof mutation>;
let enable: ReturnType<typeof mutation>;
let revoke: ReturnType<typeof mutation>;

beforeEach(() => {
  mounted = createUiMount();
  disable = mutation({ userId: "u-1", status: "disabled" });
  enable = mutation({ userId: "u-1", status: "active" });
  revoke = mutation();
  h.useDisableSchoolMember.mockReturnValue(disable);
  h.useEnableSchoolMember.mockReturnValue(enable);
  h.useRevokeSchoolInvitation.mockReturnValue(revoke);
  h.useCreateSchoolInvitation.mockReturnValue(mutation());
  h.useSchoolMembers.mockReturnValue(page([member({})]));
  h.useSchoolInvitations.mockReturnValue(page([invitation()]));
});
afterEach(async () => {
  await mounted.unmount();
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("SchoolUsersView", () => {
  it("lists members with class chips and wires q / role / status filters", async () => {
    await mounted.render(<SchoolUsersView />);
    expect(mounted.container.textContent).toContain("李老师");
    expect(mounted.container.textContent).toContain("高一 1 班 · 班主任");
    expect(lastMembersQuery()).toMatchObject({ page: 1, pageSize: 20 });

    await clickEl(buttonByText(mounted.container, "管理员"));
    expect(lastMembersQuery().role).toBe("school_admin");
    await clickEl(buttonByText(mounted.container, "已停用"));
    expect(lastMembersQuery().status).toBe("disabled");
    await typeValue(mounted.container.querySelector('input[aria-label="搜索教师"]'), "李");
    await clickEl(buttonByText(mounted.container, "搜索"));
    expect(lastMembersQuery().q).toBe("李");
  });

  it("confirms before disabling, says ownership is unchanged, and calls disable with the user id", async () => {
    await mounted.render(<SchoolUsersView />);
    await clickEl(buttonByText(mounted.container, "停用"));
    await flushMotion();
    expect(disable.mutateAsync).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("归属不变");
    await clickEl($body("[data-dialog-confirm]"));
    await flushMotion();
    expect(disable.mutateAsync).toHaveBeenCalledWith("u-1");
  });

  it("enables a disabled member without a confirmation", async () => {
    h.useSchoolMembers.mockReturnValue(page([member({ status: "disabled" })]));
    await mounted.render(<SchoolUsersView />);
    await clickEl(buttonByText(mounted.container, "启用"));
    expect(enable.mutateAsync).toHaveBeenCalledWith("u-1");
  });

  it.each([
    ["cannot_disable_self", "不能停用自己"],
    ["last_school_admin", "最后一位可用的管理员"],
  ])("maps %s from the server to Chinese copy", async (code, copy) => {
    disable.mutateAsync.mockRejectedValue(new ApiError(code, 409, "server text", {}));
    await mounted.render(<SchoolUsersView />);
    await clickEl(buttonByText(mounted.container, "停用"));
    await clickEl($body("[data-dialog-confirm]"));
    await flushMotion();
    const alert = mounted.container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain(copy);
    expect(alert?.textContent).not.toContain("server text");
  });

  it("shows pending invitations and revokes one after confirmation", async () => {
    await mounted.render(<SchoolUsersView />);
    await clickEl(buttonByText(mounted.container, "待接受的邀请"));
    expect(h.useSchoolInvitations.mock.calls.at(-1)![0]).toMatchObject({ status: "pending" });
    expect(mounted.container.textContent).toContain("new@x.cn");
    await clickEl(buttonByText(mounted.container, "撤销"));
    await flushMotion();
    expect(revoke.mutateAsync).not.toHaveBeenCalled();
    await clickEl($body("[data-dialog-confirm]"));
    await flushMotion();
    expect(revoke.mutateAsync).toHaveBeenCalledWith("i-1");
  });

  it("opens the invite dialog from the header action", async () => {
    await mounted.render(<SchoolUsersView />);
    await clickEl(buttonByText(mounted.container, "邀请教师"));
    await flushMotion();
    expect($body('input[name="email"]')).not.toBeNull();
  });

  it("resets the invitation mutation when the result dialog closes, so the one-time password leaves the cache", async () => {
    const create = mutation({
      invitation: invitation({ email: "li@x.cn" }),
      initialPassword: "Once-Pass-7",
      loginUrl: "https://jianti.example/",
    });
    h.useCreateSchoolInvitation.mockReturnValue(create);
    await mounted.render(<SchoolUsersView />);
    await clickEl(buttonByText(mounted.container, "邀请教师"));
    await flushMotion();
    await typeValue($body('input[name="email"]'), "li@x.cn");
    await clickEl($body('button[type="submit"][form="invite-teacher-form"]'));
    await flushMotion();
    expect(document.body.textContent).toContain("Once-Pass-7");
    expect(create.reset).not.toHaveBeenCalled();

    await clickEl(buttonByText(document.body, "我已保存，关闭"));
    await flushMotion();
    expect(create.reset).toHaveBeenCalled();
    expect(document.body.textContent).not.toContain("Once-Pass-7");
  });
});
