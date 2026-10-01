// @vitest-environment happy-dom
/**
 * 运营重置密码流程：运营自己设置新密码（输入两次校验）→ 提交 → 完成；取消不发请求；
 * 关闭 / 卸载时 reset()；错误码映射成中文；密码不回显、不写任何存储。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiClient from "@jianti/api-client";
import { ApiError } from "@jianti/api-client";
import {
  $body, clickEl, createUiMount, dialogByTitle, fillPasswordDialog, flushMotion, type UiMounted,
} from "@jianti/ui/test-utils";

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
  mutation = { mutateAsync: vi.fn().mockResolvedValue({ userId: "u-7", initialPassword: null }), isPending: false, reset: vi.fn() };
  h.usePlatformResetPassword.mockReturnValue(mutation);
});

afterEach(async () => {
  await mounted.unmount();
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("PlatformResetPasswordFlow", () => {
  it("opens a form asking for the new password twice; nothing is sent until both match the rules", async () => {
    await mounted.render(<PlatformResetPasswordFlow target={TARGET} onClose={() => {}} />);
    await flushMotion();
    const dialog = dialogByTitle("重置密码");
    expect(dialog.textContent).toContain("王老师");
    expect(dialog.textContent).toContain("原密码立即失效");
    expect(dialog.querySelector('input[name="newPassword"]')).not.toBeNull();
    expect(dialog.querySelector('input[name="confirmPassword"]')).not.toBeNull();
    expect(dialog.querySelector('input[name="currentPassword"]')).toBeNull();

    await fillPasswordDialog("重置密码", { next: "abc", confirm: "abc" });
    await fillPasswordDialog("重置密码", { next: "abcdef", confirm: "abcdeg" });
    expect(dialogByTitle("重置密码").textContent).toContain("两次输入的密码不一致");
    expect(mutation.mutateAsync).not.toHaveBeenCalled();
  });

  it("submits the chosen password with the user id, confirms, and resets the mutation on finish", async () => {
    const onClose = vi.fn();
    await mounted.render(<PlatformResetPasswordFlow target={TARGET} onClose={onClose} />);
    await flushMotion();
    await fillPasswordDialog("重置密码", { next: "Chosen-pass-1", confirm: "Chosen-pass-1" });

    expect(mutation.mutateAsync).toHaveBeenCalledWith({ id: "u-7", newPassword: "Chosen-pass-1" });
    const done = dialogByTitle("重置密码");
    expect(done.textContent).toContain("已重置「王老师」的密码");
    expect(done.textContent).not.toContain("Chosen-pass-1");
    expect(JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage })).not.toContain("Chosen-pass-1");

    await clickEl($body("[data-password-done]"));
    expect(mutation.reset).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("clears the mutation when the flow unmounts", async () => {
    await mounted.render(<PlatformResetPasswordFlow target={TARGET} onClose={() => {}} />);
    await flushMotion();
    mutation.reset.mockClear();
    await mounted.unmount();
    expect(mutation.reset).toHaveBeenCalled();
    mounted = createUiMount();
  });

  it("cancelling sends nothing and closes", async () => {
    const onClose = vi.fn();
    await mounted.render(<PlatformResetPasswordFlow target={TARGET} onClose={onClose} />);
    await flushMotion();
    await clickEl(dialogByTitle("重置密码").querySelector("footer .btn:not(.btn-primary)"));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mutation.mutateAsync).not.toHaveBeenCalled();
  });

  it("maps a server error code to Chinese copy inside the form and keeps it open for retry", async () => {
    mutation.mutateAsync.mockRejectedValue(new ApiError("cannot_reset_self", 409, "server text", {}));
    await mounted.render(<PlatformResetPasswordFlow target={TARGET} onClose={() => {}} />);
    await flushMotion();
    await fillPasswordDialog("重置密码", { next: "Chosen-pass-1", confirm: "Chosen-pass-1" });
    const dialog = dialogByTitle("重置密码");
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain("不能重置自己的密码");
    expect(dialog.textContent).not.toContain("server text");
    expect(dialog.querySelector('input[name="newPassword"]')).not.toBeNull();
  });
});

describe("describeResetPasswordError", () => {
  it("covers every code the endpoint can return, by code and not by message", () => {
    const of = (code: string) => describeResetPasswordError(new ApiError(code, 400, "english server text", {}));
    expect(of("cannot_reset_self")).toContain("不能重置自己");
    expect(of("user_not_resettable")).toContain("找不到");
    expect(of("casdoor_admin_unavailable")).toContain("未配置管理凭据");
    expect(of("casdoor_admin_failed")).toContain("账号服务调用失败");
    expect(of("validation_failed")).toContain("6～64 位");
    expect(of("not_found")).toContain("不存在");
    expect(of("weird_code")).toContain("weird_code");
    expect(of("cannot_reset_self")).not.toContain("english");
    expect(describeResetPasswordError(new TypeError("net"))).toContain("网络异常");
  });
});
