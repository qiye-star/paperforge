// @vitest-environment happy-dom
/** 重置密码流程：确认 → 一次性新密码（不可误关、关闭即清、不落存储）→ 错误码映射。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@jianti/api-client";
import { $body, clickEl, confirmIn, createUiMount, dialogByTitle, flushMotion, keyOn, queryDialog, type UiMounted } from "@jianti/ui/test-utils";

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
  it("asks for confirmation first, then shows the one-time password; it cannot be dismissed and is cleared on close", async () => {
    const run = vi.fn().mockResolvedValue({ userId: "u-1", initialPassword: "Fresh-Pass-9" });
    const onClose = vi.fn();
    const onCleared = vi.fn();
    await mounted.render(<ResetPasswordFlow target={TEACHER} run={run} onClose={onClose} onCleared={onCleared} />);
    await flushMotion();

    expect(dialogByTitle("重置教师密码").textContent).toContain("旧密码立即失效");
    expect(run).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain("Fresh-Pass-9");

    await confirmIn("重置教师密码");
    expect(run).toHaveBeenCalledWith("u-1");
    const secret = dialogByTitle("密码已重置");
    expect(secret.textContent).toContain("Fresh-Pass-9");
    expect(secret.textContent).toContain("仅显示一次");
    expect(secret.querySelector('[aria-label="关闭"]')).toBeNull();

    await keyOn(document.activeElement ?? document.body, "Escape");
    await flushMotion();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Fresh-Pass-9");

    await clickEl($body("[data-secret-ack]"));
    expect(onCleared).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    // 父级把 target 置空后，密码不在页面上。
    await mounted.render(<ResetPasswordFlow target={null} run={run} onClose={onClose} onCleared={onCleared} />);
    await flushMotion();
    expect(document.body.textContent).not.toContain("Fresh-Pass-9");
  });

  it("clears the password when the target changes or the flow unmounts, and never writes web storage", async () => {
    const run = vi.fn().mockResolvedValue({ userId: "u-1", initialPassword: "Fresh-Pass-9" });
    await mounted.render(<ResetPasswordFlow target={TEACHER} run={run} onClose={() => {}} />);
    await flushMotion();
    await confirmIn("重置教师密码");
    expect(document.body.textContent).toContain("Fresh-Pass-9");
    expect(JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage })).not.toContain("Fresh-Pass-9");

    await mounted.render(<ResetPasswordFlow target={STUDENT} run={run} onClose={() => {}} />);
    await flushMotion();
    expect(document.body.textContent).not.toContain("Fresh-Pass-9");
    expect(queryDialog("重置学生密码")).not.toBeNull();
  });

  it("cancel closes without calling the server", async () => {
    const run = vi.fn();
    const onClose = vi.fn();
    await mounted.render(<ResetPasswordFlow target={TEACHER} run={run} onClose={onClose} />);
    await flushMotion();
    await clickEl(dialogByTitle("重置教师密码").querySelector("[data-dialog-cancel]"));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    ["cannot_reset_self", 409, "不能重置自己的密码"],
    ["user_not_resettable", 422, "账号服务里找不到"],
    ["casdoor_admin_unavailable", 503, "未配置账号服务"],
    ["casdoor_admin_failed", 502, "密码没有被重置"],
  ])("maps %s to Chinese copy inside the confirm dialog and keeps it open for retry", async (code, status, copy) => {
    const run = vi.fn().mockRejectedValue(new ApiError(code, status, "server text", {}));
    const onFailed = vi.fn();
    await mounted.render(<ResetPasswordFlow target={TEACHER} run={run} onClose={() => {}} onFailed={onFailed} />);
    await flushMotion();
    await confirmIn("重置教师密码");
    const dialog = dialogByTitle("重置教师密码");
    expect(dialog.textContent).toContain(copy);
    expect(dialog.textContent).not.toContain("server text");
    expect(queryDialog("密码已重置")).toBeNull();
    expect(onFailed).toHaveBeenCalledTimes(1);
  });

  it("maps student_has_no_account to the open-an-account hint", async () => {
    const run = vi.fn().mockRejectedValue(new ApiError("student_has_no_account", 422, "x", {}));
    await mounted.render(<ResetPasswordFlow target={STUDENT} run={run} onClose={() => {}} />);
    await flushMotion();
    await confirmIn("重置学生密码");
    expect(dialogByTitle("重置学生密码").textContent).toContain("该学生还没有账号，先开通账号");
  });
});
