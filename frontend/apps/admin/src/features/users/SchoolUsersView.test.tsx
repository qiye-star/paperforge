// @vitest-environment happy-dom
/** 校管教师管理：过滤接线、停用确认（数据归属不变文案）、启用、错误码映射、待接受邀请与撤销。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiClient from "@jianti/api-client";
import { ApiError, type SchoolInvitation, type SchoolMember } from "@jianti/api-client";
import {
  $body, clickEl, createUiMount, dialogByTitle, fillPasswordDialog, flushMotion, queryDialog, typeValue, type UiMounted,
} from "@jianti/ui/test-utils";

const h = vi.hoisted(() => ({
  useSchoolMembers: vi.fn(),
  useSchoolInvitations: vi.fn(),
  useCreateSchoolInvitation: vi.fn(),
  useDisableSchoolMember: vi.fn(),
  useEnableSchoolMember: vi.fn(),
  useRevokeSchoolInvitation: vi.fn(),
  useSchoolPeople: vi.fn(),
  useSchoolMemberResetPassword: vi.fn(),
  useSchoolStudentResetPassword: vi.fn(),
  useClasses: vi.fn(),
  useClass: vi.fn(),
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

const PEOPLE = {
  members: [
    { userId: "a-1", displayName: "管理员甲", email: null, role: "school_admin", status: "active" },
    { userId: "u-1", displayName: "李老师", email: "li@x.cn", role: "teacher", status: "active" },
  ],
  classes: [
    { id: "c-1", name: "高一 1 班", grade: "高一", schoolYear: "2026-2027", archived: false, headTeacherId: "u-1", studentCount: 42, linkedStudentCount: 1, subject: null },
  ],
  teacherClasses: [{ userId: "u-1", classId: "c-1", role: "lead", isHead: true }],
  counts: { admins: 1, teachers: 1, studentsWithAccount: 1, studentsRosterOnly: 41, classes: 1 },
  truncated: false,
};
const CLASS_LIST = [{ id: "c-1", name: "高一 1 班", grade: "高一", schoolYear: "2026-2027", subject: "数学", archived: false, studentCount: 2, myRole: null }];
const CLASS_DETAIL = {
  ...CLASS_LIST[0],
  students: [
    { id: "s-1", name: "张三", studentNo: "001", seatNumber: "1", account: { userId: "acc-1", displayName: "zhangsan" } },
    { id: "s-2", name: "李四", studentNo: "002", seatNumber: null, account: null },
  ],
};

function tabByText(text: string): HTMLElement {
  const hit = [...mounted.container.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => tab.textContent?.trim() === text);
  if (!hit) throw new Error(`找不到页签「${text}」`);
  return hit;
}

function buttonLabels(root: ParentNode): (string | undefined)[] {
  return [...root.querySelectorAll("button")].map((button) => button.textContent?.trim());
}

let mounted: UiMounted;
let resetMember: ReturnType<typeof mutation>;
let resetStudent: ReturnType<typeof mutation>;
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
  resetMember = mutation({ userId: "u-1", initialPassword: null });
  resetStudent = mutation({ userId: "acc-1", initialPassword: null });
  h.useSchoolMemberResetPassword.mockReturnValue(resetMember);
  h.useSchoolStudentResetPassword.mockReturnValue(resetStudent);
  h.useSchoolPeople.mockReturnValue({ data: PEOPLE, isPending: false, isError: false, refetch: vi.fn() });
  h.useClasses.mockReturnValue({ data: CLASS_LIST, isPending: false, isError: false, refetch: vi.fn() });
  h.useClass.mockReturnValue({ data: CLASS_DETAIL, isPending: false, isError: false, refetch: vi.fn() });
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

  it("resets a teacher password: set it twice, nothing echoed, and the mutation is cleared when it closes", async () => {
    await mounted.render(<SchoolUsersView />);
    await clickEl(buttonByText(mounted.container, "重置密码"));
    await flushMotion();
    expect(resetMember.mutateAsync).not.toHaveBeenCalled();
    await fillPasswordDialog("重置密码", { next: "Fresh-Pass-9", confirm: "Fresh-Pass-9" });
    expect(resetMember.mutateAsync).toHaveBeenCalledWith({ id: "u-1", newPassword: "Fresh-Pass-9" });
    expect(dialogByTitle("重置密码").textContent).toContain("已重置");
    expect(document.body.textContent).not.toContain("Fresh-Pass-9");
    expect(resetMember.reset).not.toHaveBeenCalled();

    await clickEl($body("[data-password-done]"));
    await flushMotion();
    expect(resetMember.reset).toHaveBeenCalled();
  });

  it("does not offer password reset for administrators or members who have not accepted the invitation", async () => {
    h.useSchoolMembers.mockReturnValue(
      page([member({ userId: "a-1", role: "school_admin", displayName: "管理员甲" }), member({ userId: "u-9", status: "invited", displayName: "新老师" })]),
    );
    await mounted.render(<SchoolUsersView />);
    expect(buttonLabels(mounted.container)).not.toContain("重置密码");
  });

  it("maps reset errors from the server (self reset) to Chinese copy", async () => {
    resetMember.mutateAsync.mockRejectedValue(new ApiError("cannot_reset_self", 409, "server text", {}));
    await mounted.render(<SchoolUsersView />);
    await clickEl(buttonByText(mounted.container, "重置密码"));
    await flushMotion();
    await fillPasswordDialog("重置密码", { next: "Fresh-Pass-9", confirm: "Fresh-Pass-9" });
    const text = dialogByTitle("重置密码").textContent ?? "";
    expect(text).toContain("不能重置自己的密码");
    expect(text).not.toContain("server text");
  });

  it("opens a teacher detail sheet with the teaching relations from /school/people, including a mini relation graph", async () => {
    await mounted.render(<SchoolUsersView />);
    await clickEl(mounted.container.querySelector('[data-open-teacher="u-1"]'));
    await flushMotion();
    const sheet = $body('[data-teacher-detail="u-1"]')!;
    expect(sheet.textContent).toContain("li@x.cn");
    expect(sheet.textContent).toContain("高一 1 班");
    expect(sheet.textContent).toContain("班主任");
    expect(sheet.textContent).toContain("高一 · 42 人");
    expect(sheet.querySelectorAll("[data-rg-node]").length).toBe(2);
  });

  it("row action buttons do not open the detail sheet", async () => {
    await mounted.render(<SchoolUsersView />);
    await clickEl(buttonByText(mounted.container, "停用"));
    await flushMotion();
    expect($body("[data-teacher-detail]")).toBeNull();
  });

  it("students tab: lists a class roster, only linked students get a reset button, and the reset targets the student id", async () => {
    await mounted.render(<SchoolUsersView />);
    await clickEl(tabByText("学生"));
    await flushMotion();
    expect(h.useClass).toHaveBeenLastCalledWith("c-1");
    expect(buttonLabels(mounted.container)).not.toContain("邀请教师");
    const rows = [...mounted.container.querySelectorAll("tbody tr")];
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain("张三");
    expect(rows[0]!.textContent).toContain("已开通");
    expect(rows[1]!.textContent).toContain("未开通账号");
    expect(rows[1]!.querySelector("button")).toBeNull();
    expect(buttonLabels(mounted.container).filter((label) => label === "重置密码")).toHaveLength(1);

    await clickEl(buttonByText(rows[0] as HTMLElement, "重置密码"));
    await flushMotion();
    await fillPasswordDialog("重置密码", { next: "Stu-Pass-3", confirm: "Stu-Pass-3" });
    expect(resetStudent.mutateAsync).toHaveBeenCalledWith({ id: "s-1", newPassword: "Stu-Pass-3" });
    expect(dialogByTitle("重置密码").textContent).toContain("已重置");
    expect(document.body.textContent).not.toContain("Stu-Pass-3");
  });

  it("students tab: a 422 student_has_no_account from the server is explained and the roster is refreshed", async () => {
    const refetch = vi.fn();
    h.useClass.mockReturnValue({ data: CLASS_DETAIL, isPending: false, isError: false, refetch });
    resetStudent.mutateAsync.mockRejectedValue(new ApiError("student_has_no_account", 422, "server text", {}));
    await mounted.render(<SchoolUsersView />);
    await clickEl(tabByText("学生"));
    await flushMotion();
    await clickEl(buttonByText(mounted.container, "重置密码"));
    await flushMotion();
    await fillPasswordDialog("重置密码", { next: "Stu-Pass-3", confirm: "Stu-Pass-3" });
    expect(dialogByTitle("重置密码").textContent).toContain("该学生还没有账号，先开通账号");
    expect(refetch).toHaveBeenCalled();
  });

  it("students tab: filters the roster by account state", async () => {
    await mounted.render(<SchoolUsersView />);
    await clickEl(tabByText("学生"));
    await clickEl(buttonByText(mounted.container, "未开通"));
    const rows = [...mounted.container.querySelectorAll("tbody tr")];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain("李四");
  });

  it("opens the people relation sheet with counts and a teacher-class graph", async () => {
    await mounted.render(<SchoolUsersView />);
    expect(queryDialog("人员关系")).toBeNull();
    await clickEl(buttonByText(mounted.container, "人员关系"));
    await flushMotion();
    const sheet = dialogByTitle("人员关系");
    expect(sheet.querySelector('[data-people-count="students"]')?.textContent).toContain("已开通账号 1 · 仅名册 41");
    expect(sheet.querySelector('[data-people-count="students"] .people-count-value')?.textContent).toBe("42");
    expect(sheet.querySelector('[data-rg-node="t:u-1"]')).not.toBeNull();
    expect(sheet.querySelector('[data-rg-node="c:c-1"]')).not.toBeNull();
    expect(sheet.querySelector('[data-rg-node="t:a-1"]')).toBeNull();
  });

  it("resets a teacher password: set it twice, nothing echoed, and the mutation is cleared when it closes", async () => {
    await mounted.render(<SchoolUsersView />);
    await clickEl(buttonByText(mounted.container, "重置密码"));
    await flushMotion();
    expect(resetMember.mutateAsync).not.toHaveBeenCalled();
    await fillPasswordDialog("重置密码", { next: "Fresh-Pass-9", confirm: "Fresh-Pass-9" });
    expect(resetMember.mutateAsync).toHaveBeenCalledWith({ id: "u-1", newPassword: "Fresh-Pass-9" });
    expect(dialogByTitle("重置密码").textContent).toContain("已重置");
    expect(document.body.textContent).not.toContain("Fresh-Pass-9");
    expect(resetMember.reset).not.toHaveBeenCalled();

    await clickEl($body("[data-password-done]"));
    await flushMotion();
    expect(resetMember.reset).toHaveBeenCalled();
  });

  it("does not offer password reset for administrators or members who have not accepted the invitation", async () => {
    h.useSchoolMembers.mockReturnValue(
      page([member({ userId: "a-1", role: "school_admin", displayName: "管理员甲" }), member({ userId: "u-9", status: "invited", displayName: "新老师" })]),
    );
    await mounted.render(<SchoolUsersView />);
    expect(buttonLabels(mounted.container)).not.toContain("重置密码");
  });

  it("maps reset errors from the server (self reset) to Chinese copy", async () => {
    resetMember.mutateAsync.mockRejectedValue(new ApiError("cannot_reset_self", 409, "server text", {}));
    await mounted.render(<SchoolUsersView />);
    await clickEl(buttonByText(mounted.container, "重置密码"));
    await flushMotion();
    await fillPasswordDialog("重置密码", { next: "Fresh-Pass-9", confirm: "Fresh-Pass-9" });
    const text = dialogByTitle("重置密码").textContent ?? "";
    expect(text).toContain("不能重置自己的密码");
    expect(text).not.toContain("server text");
  });

  it("opens a teacher detail sheet with the teaching relations from /school/people, including a mini relation graph", async () => {
    await mounted.render(<SchoolUsersView />);
    await clickEl(mounted.container.querySelector('[data-open-teacher="u-1"]'));
    await flushMotion();
    const sheet = $body('[data-teacher-detail="u-1"]')!;
    expect(sheet.textContent).toContain("li@x.cn");
    expect(sheet.textContent).toContain("高一 1 班");
    expect(sheet.textContent).toContain("班主任");
    expect(sheet.textContent).toContain("高一 · 42 人");
    expect(sheet.querySelectorAll("[data-rg-node]").length).toBe(2);
  });

  it("row action buttons do not open the detail sheet", async () => {
    await mounted.render(<SchoolUsersView />);
    await clickEl(buttonByText(mounted.container, "停用"));
    await flushMotion();
    expect($body("[data-teacher-detail]")).toBeNull();
  });

  it("students tab: lists a class roster, only linked students get a reset button, and the reset targets the student id", async () => {
    await mounted.render(<SchoolUsersView />);
    await clickEl(tabByText("学生"));
    await flushMotion();
    expect(h.useClass).toHaveBeenLastCalledWith("c-1");
    expect(buttonLabels(mounted.container)).not.toContain("邀请教师");
    const rows = [...mounted.container.querySelectorAll("tbody tr")];
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain("张三");
    expect(rows[0]!.textContent).toContain("已开通");
    expect(rows[1]!.textContent).toContain("未开通账号");
    expect(rows[1]!.querySelector("button")).toBeNull();
    expect(buttonLabels(mounted.container).filter((label) => label === "重置密码")).toHaveLength(1);

    await clickEl(buttonByText(rows[0] as HTMLElement, "重置密码"));
    await flushMotion();
    await fillPasswordDialog("重置密码", { next: "Stu-Pass-3", confirm: "Stu-Pass-3" });
    expect(resetStudent.mutateAsync).toHaveBeenCalledWith({ id: "s-1", newPassword: "Stu-Pass-3" });
    expect(dialogByTitle("重置密码").textContent).toContain("已重置");
    expect(document.body.textContent).not.toContain("Stu-Pass-3");
  });

  it("students tab: a 422 student_has_no_account from the server is explained and the roster is refreshed", async () => {
    const refetch = vi.fn();
    h.useClass.mockReturnValue({ data: CLASS_DETAIL, isPending: false, isError: false, refetch });
    resetStudent.mutateAsync.mockRejectedValue(new ApiError("student_has_no_account", 422, "server text", {}));
    await mounted.render(<SchoolUsersView />);
    await clickEl(tabByText("学生"));
    await flushMotion();
    await clickEl(buttonByText(mounted.container, "重置密码"));
    await flushMotion();
    await fillPasswordDialog("重置密码", { next: "Stu-Pass-3", confirm: "Stu-Pass-3" });
    expect(dialogByTitle("重置密码").textContent).toContain("该学生还没有账号，先开通账号");
    expect(refetch).toHaveBeenCalled();
  });

  it("students tab: filters the roster by account state", async () => {
    await mounted.render(<SchoolUsersView />);
    await clickEl(tabByText("学生"));
    await clickEl(buttonByText(mounted.container, "未开通"));
    const rows = [...mounted.container.querySelectorAll("tbody tr")];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain("李四");
  });

  it("opens the people relation sheet with counts and a teacher-class graph", async () => {
    await mounted.render(<SchoolUsersView />);
    expect(queryDialog("人员关系")).toBeNull();
    await clickEl(buttonByText(mounted.container, "人员关系"));
    await flushMotion();
    const sheet = dialogByTitle("人员关系");
    expect(sheet.querySelector('[data-people-count="students"]')?.textContent).toContain("已开通账号 1 · 仅名册 41");
    expect(sheet.querySelector('[data-people-count="students"] .people-count-value')?.textContent).toBe("42");
    expect(sheet.querySelector('[data-rg-node="t:u-1"]')).not.toBeNull();
    expect(sheet.querySelector('[data-rg-node="c:c-1"]')).not.toBeNull();
    expect(sheet.querySelector('[data-rg-node="t:a-1"]')).toBeNull();
  });
});
