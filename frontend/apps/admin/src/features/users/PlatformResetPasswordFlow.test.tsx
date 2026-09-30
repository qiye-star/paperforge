// @vitest-environment happy-dom
/**
 * 运营重置密码流程：先确认（原密码立即失效、新密码只显示一次）→ 一次性密码面板；关闭 / 卸载时清空并 reset()；
 * 显示期间 Esc 关不掉；错误码映射成中文；不写任何存储。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiClient from "@jianti/api-client";
import { ApiError } from "@jianti/api-client";
import { $body, clickEl, createUiMount, dialogByTitle, flushMotion, keyOn, queryDialog, type UiMounted } from "@jianti/ui/test-utils";

const h = vi.hoisted(() => ({ usePlatformResetPassword: vi.fn() }));

vi.mock("@jianti/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiClient>();
  return { ...actual, ...h };
});

import { describeResetPasswordError } from "./passwordErrors";
import { PlatformResetPasswordFlow } from "./PlatformResetPasswordFlow";

const TARGET = { id: "u-7", displayName: "王老师" };

let mounted: UiMounted;
let mutation: { mutateAsync: ReturnType<typeof vi.fn>; isPending: boolean; reset: ReturnType<typeof vi.fn> };

beforeEach(() => {
  mounted = createUiMount();
  mutation = { mutateAsync: vi.fn().mockResolvedValue({ userId: "u-7", initialPassword: "Fresh-Pass-42" }), isPending: false, reset: vi.fn() };
  h.usePlatformResetPassword.mockReturnValue(mutation);
});

afterEach(async () => {
  await mounted.unmount();
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("PlatformResetPasswordFlow", () => {
  it("asks first: original password invalid at once, new one shown once; nothing is sent before confirming", async () => {
    await mounted.render(<PlatformResetPasswordFlow target={TARGET} onClose={() => {}} />);
    await flushMotion();
    const dialog = dialogByTitle("重置密码");
    expect(dialog.textContent).toContain("王老师");
    expect(dialog.textContent).toContain("原密码立即失效");
    expect(dialog.textContent).toContain("只显示一次");
    expect(mutation.mutateAsync).not.toHaveBeenCalled();
  });

  it("shows the new password in the one-time panel, blocks Esc, and clears it (with reset) on acknowledge", async () => {
    const onClose = vi.fn();
    Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn().mockResolvedValue(undefined) }, configurable: true });
    await mounted.render(<PlatformResetPasswordFlow target={TARGET} onClose={onClose} />);
    await flushMotion();
    await clickEl($body("[data-dialog-confirm]"));
    await flushMotion();

    expect(mutation.mutateAsync).toHaveBeenCalledWith("u-7");
    expect(document.body.textContent).toContain("Fresh-Pass-42");
    expect(document.body.textContent).toContain("仅显示一次，关闭后无法再次查看");
    // 确认框已让位给密码面板。
    expect(queryDialog("重置密码")).toBeNull();
    expect(queryDialog("已重置")).not.toBeNull();

    await keyOn(document.activeElement ?? document.body, "Escape");
    await flushMotion();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Fresh-Pass-42");
    expect($body('button[aria-label="关闭"]')).toBeNull();

    await clickEl($body("[data-secret-ack]"));
    expect(mutation.reset).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);

    // 父级清空 target 之后密码不再在 DOM 里，也没有进任何存储。
    await mounted.render(<PlatformResetPasswordFlow target={null} onClose={onClose} />);
    await flushMotion();
    expect(document.body.textContent).not.toContain("Fresh-Pass-42");
    expect(JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage })).not.toContain("Fresh-Pass-42");
  });

  it("clears the mutation when the flow unmounts while a password is on screen", async () => {
    await mounted.render(<PlatformResetPasswordFlow target={TARGET} onClose={() => {}} />);
    await flushMotion();
    await clickEl($body("[data-dialog-confirm]"));
    await flushMotion();
    expect(document.body.textContent).toContain("Fresh-Pass-42");
    mutation.reset.mockClear();
    await mounted.unmount();
    expect(mutation.reset).toHaveBeenCalled();
    mounted = createUiMount();
  });

  it("cancelling the confirm sends nothing and closes", async () => {
    const onClose = vi.fn();
    await mounted.render(<PlatformResetPasswordFlow target={TARGET} onClose={onClose} />);
    await flushMotion();
    await clickEl($body("[data-dialog-cancel]"));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mutation.mutateAsync).not.toHaveBeenCalled();
  });

  it("maps a server error code to Chinese copy inside the confirm and never shows a password", async () => {
    mutation.mutateAsync.mockRejectedValue(new ApiError("cannot_reset_self", 409, "server text", {}));
    await mounted.render(<PlatformResetPasswordFlow target={TARGET} onClose={() => {}} />);
    await flushMotion();
    await clickEl($body("[data-dialog-confirm]"));
    await flushMotion();
    const dialog = dialogByTitle("重置密码");
    expect(dialog.textContent).toContain("不能重置自己的密码");
    expect(dialog.textContent).not.toContain("server text");
    expect(document.body.querySelector("[data-secret-value]")).toBeNull();
  });
});

describe("describeResetPasswordError", () => {
  it("covers every code the endpoint can return, by code and not by message", () => {
    const of = (code: string) => describeResetPasswordError(new ApiError(code, 400, "english server text", {}));
    expect(of("cannot_reset_self")).toContain("不能重置自己");
    expect(of("user_not_resettable")).toContain("找不到");
    expect(of("casdoor_admin_unavailable")).toContain("未配置管理凭据");
    expect(of("casdoor_admin_failed")).toContain("账号服务调用失败");
    expect(of("not_found")).toContain("不存在");
    expect(of("weird_code")).toContain("weird_code");
    expect(of("cannot_reset_self")).not.toContain("english");
    expect(describeResetPasswordError(new TypeError("net"))).toContain("网络异常");
  });
});
