// @vitest-environment happy-dom
/** 设置 / 修改密码对话框：两次输入校验、规则、当前密码、成功与失败、关闭即清。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChangePasswordDialog, SetPasswordDialog } from "./PasswordDialog";
import { validateNewPassword, validatePasswordPair } from "./passwordRules";
import {
  $body, clickEl, createUiMount, dialogByTitle, fillPasswordDialog, flushMotion, queryDialog, type UiMounted,
} from "./test-utils";

let mounted: UiMounted;
beforeEach(() => {
  mounted = createUiMount();
});
afterEach(async () => {
  await mounted.unmount();
  document.body.innerHTML = "";
});

describe("password rules", () => {
  it("accepts 6-64 chars of any kind and rejects blanks, short and long ones", () => {
    for (const ok of ["123456", "abcdef", "!@#$%^", "密码密码密码密码", "x".repeat(64)]) {
      expect(validateNewPassword(ok)).toBeNull();
    }
    expect(validateNewPassword("")).toBe("请输入新密码");
    expect(validateNewPassword("12345")).toBe("密码至少 6 位");
    expect(validateNewPassword("x".repeat(65))).toBe("密码最多 64 位");
    expect(validateNewPassword("has space")).toBe("密码不能包含空格");
    expect(validateNewPassword("tab\tchar1")).toBe("密码不能包含空格");
  });

  it("requires the confirmation to be typed and to match", () => {
    expect(validatePasswordPair("abcdef", "")).toBe("请再输入一次新密码");
    expect(validatePasswordPair("abcdef", "abcdeg")).toBe("两次输入的密码不一致");
    expect(validatePasswordPair("abcdef", "abcdef")).toBeNull();
    // 规则问题优先于「没确认」：先把密码本身改对。
    expect(validatePasswordPair("123", "")).toBe("密码至少 6 位");
  });
});

describe("ChangePasswordDialog", () => {
  it("needs the current password, the new one and its confirmation; sends only after all checks pass", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    await mounted.render(<ChangePasswordDialog open onClose={() => {}} onSubmit={onSubmit} />);
    await flushMotion();
    const dialog = dialogByTitle("修改密码");
    for (const name of ["currentPassword", "newPassword", "confirmPassword"]) {
      expect(dialog.querySelector(`input[name="${name}"][type="password"]`)).not.toBeNull();
    }

    await fillPasswordDialog("修改密码", { current: "", next: "Newpass1", confirm: "Newpass1" });
    expect(dialog.textContent).toContain("请输入当前密码");
    await fillPasswordDialog("修改密码", { current: "Old-pass-1", next: "short", confirm: "short" });
    expect(dialog.textContent).toContain("密码至少 6 位");
    await fillPasswordDialog("修改密码", { next: "Newpass1", confirm: "Newpass2" });
    expect(dialog.textContent).toContain("两次输入的密码不一致");
    await fillPasswordDialog("修改密码", { next: "Old-pass-1", confirm: "Old-pass-1" });
    expect(dialog.textContent).toContain("新密码不能与当前密码相同");
    expect(onSubmit).not.toHaveBeenCalled();

    await fillPasswordDialog("修改密码", { next: "Newpass1", confirm: "Newpass1" });
    expect(onSubmit).toHaveBeenCalledWith({ currentPassword: "Old-pass-1", newPassword: "Newpass1" });
    expect(dialogByTitle("修改密码").textContent).toContain("密码已修改");
  });

  it("shows the server's reason in place and lets the user retry", async () => {
    const onSubmit = vi
      .fn()
      .mockRejectedValueOnce(new Error("当前密码不正确"))
      .mockResolvedValueOnce(undefined);
    await mounted.render(<ChangePasswordDialog open onClose={() => {}} onSubmit={onSubmit} />);
    await flushMotion();
    await fillPasswordDialog("修改密码", { current: "wrong-one", next: "Newpass1", confirm: "Newpass1" });
    expect(dialogByTitle("修改密码").querySelector('[role="alert"]')?.textContent).toBe("当前密码不正确");
    expect(queryDialog("密码已修改")).toBeNull();

    await fillPasswordDialog("修改密码", { current: "right-one" });
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(dialogByTitle("修改密码").textContent).toContain("密码已修改");
  });

  it("toggles visibility of all three fields, and starts blank every time it opens", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    await mounted.render(<ChangePasswordDialog open onClose={() => {}} onSubmit={onSubmit} />);
    await flushMotion();
    await fillPasswordDialog("修改密码", { current: "a1", next: "b2", confirm: "c3" }, { submit: false });
    await clickEl($body(".password-toggle"));
    for (const name of ["currentPassword", "newPassword", "confirmPassword"]) {
      expect(document.body.querySelector(`input[name="${name}"]`)?.getAttribute("type")).toBe("text");
    }

    await mounted.render(<ChangePasswordDialog open={false} onClose={() => {}} onSubmit={onSubmit} />);
    await flushMotion();
    await mounted.render(<ChangePasswordDialog open onClose={() => {}} onSubmit={onSubmit} />);
    await flushMotion();
    expect(document.body.querySelector<HTMLInputElement>('input[name="newPassword"]')?.value).toBe("");
    expect(document.body.querySelector('input[name="newPassword"]')?.getAttribute("type")).toBe("password");
  });

  it("never writes the passwords to web storage", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    await mounted.render(<ChangePasswordDialog open onClose={() => {}} onSubmit={onSubmit} />);
    await flushMotion();
    await fillPasswordDialog("修改密码", { current: "Old-pass-1", next: "Secret-new-9", confirm: "Secret-new-9" });
    const stored = JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage });
    expect(stored).not.toContain("Secret-new-9");
    expect(stored).not.toContain("Old-pass-1");
  });
});

describe("SetPasswordDialog (admin reset)", () => {
  it("has no current-password field, validates twice-typed input and submits only the new password", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    await mounted.render(<SetPasswordDialog open targetName="李老师" onClose={() => {}} onSubmit={onSubmit} />);
    await flushMotion();
    const dialog = dialogByTitle("重置密码");
    expect(dialog.querySelector('input[name="currentPassword"]')).toBeNull();
    expect(dialog.textContent).toContain("为「李老师」设置新密码");

    await fillPasswordDialog("重置密码", { next: "abc", confirm: "abc" });
    expect(dialog.textContent).toContain("密码至少 6 位");
    await fillPasswordDialog("重置密码", { next: "abcdef", confirm: "abcdeg" });
    expect(dialog.textContent).toContain("两次输入的密码不一致");
    expect(onSubmit).not.toHaveBeenCalled();

    await fillPasswordDialog("重置密码", { next: "abcdef", confirm: "abcdef" });
    expect(onSubmit).toHaveBeenCalledWith("abcdef");
    const done = dialogByTitle("重置密码");
    expect(done.textContent).toContain("已重置「李老师」的密码");
    expect(done.textContent).not.toContain("abcdef");
  });
});
