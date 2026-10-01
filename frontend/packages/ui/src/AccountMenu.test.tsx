// @vitest-environment happy-dom
/** 账号菜单里的「修改密码」：位置在「退出登录」上方，点开对话框，提交走注入的回调。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AccountMenu } from "./AccountMenu";
import { $body, clickEl, createUiMount, dialogByTitle, fillPasswordDialog, flushMotion, type UiMounted } from "./test-utils";

const BASE = {
  userName: "王老师",
  email: "wang@example.com",
  tenants: [],
  activeTenantId: null,
  onSwitchTenant: vi.fn(),
  onLogout: vi.fn(),
  teacherMode: "personal",
};

let view: UiMounted;
beforeEach(() => {
  view = createUiMount();
});
afterEach(async () => {
  await view.unmount();
  document.body.innerHTML = "";
});

async function openMenu() {
  await clickEl($body(".account-trigger"));
}

describe("AccountMenu 修改密码", () => {
  it("shows 修改密码 right above 退出登录 when a handler is given", async () => {
    await view.render(<AccountMenu {...BASE} onChangePassword={vi.fn()} />);
    await openMenu();
    const items = [...document.body.querySelectorAll(".account-panel > button")].map((b) => b.textContent?.trim());
    expect(items).toEqual(["修改密码", "退出登录"]);
  });

  it("hides it when no handler is given", async () => {
    await view.render(<AccountMenu {...BASE} />);
    await openMenu();
    const items = [...document.body.querySelectorAll(".account-panel > button")].map((b) => b.textContent?.trim());
    expect(items).toEqual(["退出登录"]);
  });

  it("opens the dialog, closes the menu, and submits through the injected handler", async () => {
    const onChangePassword = vi.fn().mockResolvedValue(undefined);
    await view.render(<AccountMenu {...BASE} onChangePassword={onChangePassword} />);
    await openMenu();
    await clickEl($body(".account-change-password"));
    await flushMotion();
    expect(document.body.querySelector(".account-panel")).toBeNull();

    await fillPasswordDialog("修改密码", { current: "Old-pass-1", next: "Newpass1", confirm: "Newpass1" });
    expect(onChangePassword).toHaveBeenCalledWith({ currentPassword: "Old-pass-1", newPassword: "Newpass1" });
    expect(dialogByTitle("修改密码").textContent).toContain("密码已修改");
    expect(BASE.onLogout).not.toHaveBeenCalled();
  });
});
