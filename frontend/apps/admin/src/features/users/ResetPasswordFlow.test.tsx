// @vitest-environment happy-dom
/** 重置密码流程（教师 / 学生共用）：管理员自己设置新密码，两次输入校验；错误码映射；不落存储。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@jianti/api-client";
import {
  $body, clickEl, createUiMount, dialogByTitle, fillPasswordDialog, flushMotion, queryDialog, type UiMounted,
} from "@jianti/ui/test-utils";

import { ResetPasswordFlow, type ResetTarget } from "./ResetPasswordFlow";

const TEACHER: ResetTarget = { id: "u-1", name: "李老师", kind: "teacher" };
const STUDENT: ResetTarget = { id: "s-1", name: "张三", kind: "student" };

let mounted: UiMounted;
beforeEach(() => {
  mounted = createUiMount();
});
afterEach(async () => {
  await mounted.unmount();
  document.body.innerHTML = "";
});

describe("ResetPasswordFlow", () => {
  it("asks for the new password twice, then runs with {id, newPassword}; the password is never echoed or stored", async () => {
    const run = vi.fn().mockResolvedValue({ userId: "u-1", initialPassword: null });
    const onClose = vi.fn();
    const onCleared = vi.fn();
    await mounted.render(<ResetPasswordFlow target={TEACHER} run={run} onClose={onClose} onCleared={onCleared} />);
    await flushMotion();

    const dialog = dialogByTitle("重置密码");
    expect(dialog.textContent).toContain("为「李老师」设置新密码");
    expect(run).not.toHaveBeenCalled();

    await fillPasswordDialog("重置密码", { next: "Fresh-Pass-9", confirm: "Fresh-Pass-8" });
    expect(dialogByTitle("重置密码").textContent).toContain("两次输入的密码不一致");
    expect(run).not.toHaveBeenCalled();

    await fillPasswordDialog("重置密码", { confirm: "Fresh-Pass-9" });
    expect(run).toHaveBeenCalledWith({ id: "u-1", newPassword: "Fresh-Pass-9" });
    const done = dialogByTitle("重置密码");
    expect(done.textContent).toContain("已重置「李老师」的密码");
    expect(done.textContent).not.toContain("Fresh-Pass-9");
    expect(JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage })).not.toContain("Fresh-Pass-9");

    await clickEl($body("[data-password-done]"));
    expect(onCleared).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    // 父级把 target 置空后，对话框与密码都不在页面上。
    await mounted.render(<ResetPasswordFlow target={null} run={run} onClose={onClose} onCleared={onCleared} />);
    await flushMotion();
    expect(queryDialog("重置密码")).toBeNull();
    expect(document.body.textContent).not.toContain("Fresh-Pass-9");
  });

  it("works for a student target the same way", async () => {
    const run = vi.fn().mockResolvedValue({ userId: "u-s", initialPassword: null });
    await mounted.render(<ResetPasswordFlow target={STUDENT} run={run} onClose={() => {}} />);
    await flushMotion();
    expect(dialogByTitle("重置密码").textContent).toContain("为「张三」设置新密码");
    await fillPasswordDialog("重置密码", { next: "stu-pass-1", confirm: "stu-pass-1" });
    expect(run).toHaveBeenCalledWith({ id: "s-1", newPassword: "stu-pass-1" });
  });

  it("cancel closes without calling the server", async () => {
    const run = vi.fn();
    const onClose = vi.fn();
    await mounted.render(<ResetPasswordFlow target={TEACHER} run={run} onClose={onClose} />);
    await flushMotion();
    await clickEl(dialogByTitle("重置密码").querySelector("footer .btn:not(.btn-primary)"));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    ["cannot_reset_self", 409, "不能重置自己的密码"],
    ["user_not_resettable", 422, "账号服务里找不到"],
    ["casdoor_admin_unavailable", 503, "未配置账号服务"],
    ["casdoor_admin_failed", 502, "密码没有被重置"],
    ["validation_failed", 422, "6～64 位"],
  ])("maps %s to Chinese copy inside the form and keeps it open for retry", async (code, status, copy) => {
    const run = vi.fn().mockRejectedValue(new ApiError(code, status, "server text", {}));
    const onFailed = vi.fn();
    await mounted.render(<ResetPasswordFlow target={TEACHER} run={run} onClose={() => {}} onFailed={onFailed} />);
    await flushMotion();
    await fillPasswordDialog("重置密码", { next: "Fresh-Pass-9", confirm: "Fresh-Pass-9" });
    const dialog = dialogByTitle("重置密码");
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain(copy);
    expect(dialog.textContent).not.toContain("server text");
    expect(dialog.textContent).not.toContain("已重置「李老师」");
    expect(onFailed).toHaveBeenCalledTimes(1);
  });

  it("maps student_has_no_account to the open-an-account hint", async () => {
    const run = vi.fn().mockRejectedValue(new ApiError("student_has_no_account", 422, "x", {}));
    await mounted.render(<ResetPasswordFlow target={STUDENT} run={run} onClose={() => {}} />);
    await flushMotion();
    await fillPasswordDialog("重置密码", { next: "stu-pass-1", confirm: "stu-pass-1" });
    expect(dialogByTitle("重置密码").textContent).toContain("该学生还没有账号，先开通账号");
  });
});
