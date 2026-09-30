// @vitest-environment happy-dom
/** 邀请教师对话框：一次性初始密码的呈现与清除、结果视图不可误关、错误码映射、本地校验。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError, type SchoolInvitationCreated } from "@jianti/api-client";
import { $body, clickEl, createUiMount, flushMotion, keyOn, typeValue, type UiMounted } from "@jianti/ui/test-utils";

import { InviteTeacherDialog } from "./InviteTeacherDialog";

const CREATED: SchoolInvitationCreated = {
  invitation: { id: "i-1", email: "li@x.cn", role: "teacher", status: "pending", expiresAt: "2026-10-30T00:00:00Z", createdAt: "2026-09-30T00:00:00Z" },
  initialPassword: "Once-Pass-7",
  loginUrl: "https://jianti.example/",
};

let mounted: UiMounted;
beforeEach(() => {
  mounted = createUiMount();
});
afterEach(async () => {
  await mounted.unmount();
  document.body.innerHTML = "";
});

async function fillAndSubmit(email = "li@x.cn") {
  await typeValue($body('input[name="email"]'), email);
  await clickEl($body('button[type="submit"][form="invite-teacher-form"]'));
  await flushMotion();
}

describe("InviteTeacherDialog", () => {
  it("shows the one-time password and login link with copy buttons, cannot be dismissed, and clears on close", async () => {
    const create = vi.fn().mockResolvedValue(CREATED);
    const onClose = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    await mounted.render(<InviteTeacherDialog open onClose={onClose} create={create} />);
    await fillAndSubmit();

    expect(create).toHaveBeenCalledWith({ email: "li@x.cn", role: "teacher" });
    expect(document.body.textContent).toContain("Once-Pass-7");
    expect(document.body.textContent).toContain("仅显示一次");
    expect(document.body.textContent).toContain("https://jianti.example/");

    await clickEl($body('button[aria-label="复制初始密码"]'));
    expect(writeText).toHaveBeenCalledWith("Once-Pass-7");
    await clickEl($body('button[aria-label="复制登录链接"]'));
    expect(writeText).toHaveBeenCalledWith("https://jianti.example/");

    // Esc 不能关。
    await keyOn(document.activeElement ?? document.body, "Escape");
    await flushMotion();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Once-Pass-7");

    await clickEl($body("[data-invite-close]"));
    expect(onClose).toHaveBeenCalledTimes(1);

    await mounted.render(<InviteTeacherDialog open={false} onClose={onClose} create={create} />);
    await flushMotion();
    expect(document.body.textContent).not.toContain("Once-Pass-7");

    await mounted.render(<InviteTeacherDialog open onClose={onClose} create={create} />);
    await flushMotion();
    expect(document.body.textContent).not.toContain("Once-Pass-7");
    expect($body<HTMLInputElement>('input[name="email"]')?.value).toBe("");
  });

  it("never writes the password to web storage", async () => {
    await mounted.render(<InviteTeacherDialog open onClose={() => {}} create={vi.fn().mockResolvedValue(CREATED)} />);
    await fillAndSubmit();
    expect(JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage })).not.toContain("Once-Pass-7");
  });

  it("explains when no initial password was generated", async () => {
    await mounted.render(<InviteTeacherDialog open onClose={() => {}} create={vi.fn().mockResolvedValue({ ...CREATED, initialPassword: null })} />);
    await fillAndSubmit();
    expect(document.body.textContent).toContain("账号已存在");
    expect(document.body.textContent).not.toContain("初始密码仅显示一次");
  });

  it.each([
    ["casdoor_admin_unavailable", "未配置账号服务，请联系平台运营"],
    ["invitation_exists", "已有一条待接受的邀请"],
  ])("maps %s to Chinese copy without server text and keeps the form open", async (code, copy) => {
    const create = vi.fn().mockRejectedValue(new ApiError(code, 409, "server text", {}));
    await mounted.render(<InviteTeacherDialog open onClose={() => {}} create={create} />);
    await fillAndSubmit();
    const alert = document.body.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain(copy);
    expect(alert?.textContent).not.toContain("server text");
    expect($body('input[name="email"]')).not.toBeNull();
  });

  it("validates the email locally", async () => {
    const create = vi.fn();
    await mounted.render(<InviteTeacherDialog open onClose={() => {}} create={create} />);
    await fillAndSubmit("nope");
    expect(create).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("有效的邮箱");
  });
});
