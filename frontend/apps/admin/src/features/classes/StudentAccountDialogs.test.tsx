// @vitest-environment happy-dom
/**
 * 添加学生（可选登录用户名 → 一次性初始密码视图）与绑定 / 解绑学生邮箱对话框。
 * 对话框是纯接口注入：提交函数用 vi.fn 假体，组件用真 @jianti/ui。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError, type AddedClassStudent, type ClassStudent } from "@jianti/api-client";
import { $body, clickEl, createUiMount, flushMotion, typeValue, type UiMounted } from "@jianti/ui/test-utils";

import { describeAddStudentError, describeStudentEmailError } from "./classErrors";
import { AddStudentDialog } from "./StudentDialogs";
import { StudentEmailDialog } from "./StudentEmailDialog";

let mounted: UiMounted;

beforeEach(() => {
  mounted = createUiMount();
});

afterEach(async () => {
  await mounted.unmount();
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

const added = (patch: Partial<AddedClassStudent> = {}): AddedClassStudent => ({
  id: "s-1",
  studentNo: "0901",
  name: "李雷",
  seatNumber: null,
  account: null,
  username: null,
  initialPassword: null,
  ...patch,
});

function apiError(code: string, status = 409, extra: Record<string, unknown> = {}) {
  return new ApiError(code, status, "x", extra);
}

async function openAdd(create = vi.fn().mockResolvedValue(added()), onClose = vi.fn(), onCreated = vi.fn()) {
  await mounted.render(
    <AddStudentDialog open classLabel="七(1)班" create={create} describeError={describeAddStudentError} onCreated={onCreated} onClose={onClose} />,
  );
  await flushMotion();
  return { create, onClose, onCreated };
}

const input = (name: string) => $body<HTMLInputElement>(`input[name="${name}"]`);

describe("AddStudentDialog", () => {
  it("without a username it only adds to the roster and closes", async () => {
    const { create, onClose, onCreated } = await openAdd();
    await typeValue(input("studentNo"), "0901");
    await typeValue(input("name"), "李雷");
    await clickEl($body("[data-add-student-submit]"));
    expect(create).toHaveBeenCalledWith({ studentNo: "0901", name: "李雷", seatNumber: null });
    expect(onCreated).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
    expect($body("[data-secret-value]")).toBeNull();
  });

  it("with a username it sends it, then shows the username and the one-time password; only the ack button closes", async () => {
    const result = added({ username: "lilei.01", initialPassword: "Gen-Pass-123", account: { userId: "u", displayName: "李雷", email: null } });
    const { create, onClose } = await openAdd(vi.fn().mockResolvedValue(result));
    await typeValue(input("studentNo"), "0901");
    await typeValue(input("name"), "李雷");
    await typeValue(input("username"), "  lilei.01 ");
    await clickEl($body("[data-add-student-submit]"));
    expect(create).toHaveBeenCalledWith({ studentNo: "0901", name: "李雷", seatNumber: null, username: "lilei.01" });
    expect($body("[data-new-username]")?.textContent).toBe("lilei.01");
    expect($body("[data-secret-value]")?.textContent).toBe("Gen-Pass-123");
    expect($body(".ui-secret-login a")?.getAttribute("href")).toMatch(/\/student\/$/);
    expect(onClose).not.toHaveBeenCalled();
    await clickEl($body("[data-secret-ack]"));
    expect(onClose).toHaveBeenCalled();
  });

  it("rejects a malformed username before sending anything", async () => {
    const { create } = await openAdd();
    await typeValue(input("studentNo"), "0901");
    await typeValue(input("name"), "李雷");
    await typeValue(input("username"), "李雷01");
    await clickEl($body("[data-add-student-submit]"));
    expect(create).not.toHaveBeenCalled();
    expect($body('[role="alert"]')?.textContent).toContain("用户名不符合要求");
  });

  it("shows a code-based message when the username is taken, and stays open", async () => {
    const { onClose } = await openAdd(vi.fn().mockRejectedValue(apiError("username_taken")));
    await typeValue(input("studentNo"), "0901");
    await typeValue(input("name"), "李雷");
    await typeValue(input("username"), "taken-one");
    await clickEl($body("[data-add-student-submit]"));
    expect($body('[role="alert"]')?.textContent).toContain("用户名已被占用");
    expect(onClose).not.toHaveBeenCalled();
  });
});

const STUDENT: ClassStudent = {
  id: "s-1",
  studentNo: "0901",
  name: "李雷",
  seatNumber: null,
  account: { userId: "u-1", displayName: "李雷", email: null },
};

async function openEmail(student: ClassStudent | null, save = vi.fn().mockResolvedValue(undefined), onSaved = vi.fn(), onClose = vi.fn()) {
  await mounted.render(<StudentEmailDialog student={student} save={save} describeError={describeStudentEmailError} onSaved={onSaved} onClose={onClose} />);
  await flushMotion();
  return { save, onSaved, onClose };
}

describe("StudentEmailDialog", () => {
  it("binds an email for a student who has none", async () => {
    const { save, onSaved, onClose } = await openEmail(STUDENT);
    expect($body("[data-unbind-email]")).toBeNull();
    await typeValue(input("email"), " kid@example.com ");
    await clickEl($body("[data-save-email]"));
    expect(save).toHaveBeenCalledWith("s-1", "kid@example.com");
    expect(onSaved).toHaveBeenCalledWith(STUDENT, "kid@example.com");
    expect(onClose).toHaveBeenCalled();
  });

  it("rejects a bad format, the placeholder domain and an unchanged email without sending", async () => {
    const bound = { ...STUDENT, account: { ...STUDENT.account!, email: "kid@example.com" } };
    const { save } = await openEmail(bound);
    const alertText = () => $body('[role="alert"]')?.textContent ?? "";
    await typeValue(input("email"), "nope");
    await clickEl($body("[data-save-email]"));
    expect(alertText()).toContain("有效的邮箱");
    await typeValue(input("email"), "x@student.invalid");
    await clickEl($body("[data-save-email]"));
    expect(alertText()).toContain("占位邮箱");
    await typeValue(input("email"), "kid@example.com");
    await clickEl($body("[data-save-email]"));
    expect(alertText()).toContain("没有变化");
    expect(save).not.toHaveBeenCalled();
  });

  it("unbinds with email null and maps email_taken to a message", async () => {
    const bound = { ...STUDENT, account: { ...STUDENT.account!, email: "kid@example.com" } };
    const { save, onClose } = await openEmail(bound);
    await clickEl($body("[data-unbind-email]"));
    expect(save).toHaveBeenCalledWith("s-1", null);
    expect(onClose).toHaveBeenCalled();
  });

  it("keeps the dialog open and explains when the email is already used", async () => {
    const { onClose } = await openEmail(STUDENT, vi.fn().mockRejectedValue(apiError("email_taken")));
    await typeValue(input("email"), "used@example.com");
    await clickEl($body("[data-save-email]"));
    expect($body('[role="alert"]')?.textContent).toContain("已被其他账号使用");
    expect(onClose).not.toHaveBeenCalled();
  });
});
