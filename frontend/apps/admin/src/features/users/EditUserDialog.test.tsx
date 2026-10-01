// @vitest-environment happy-dom
/** 运营编辑用户资料对话框：只提交改动过的字段、本地校验、错误码文案。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError, type PlatformUser } from "@jianti/api-client";
import { $body, clickEl, createUiMount, flushMotion, typeValue, type UiMounted } from "@jianti/ui/test-utils";

import { EditUserDialog } from "./EditUserDialog";

const USER: PlatformUser = {
  id: "u-1",
  casdoorId: "c-1",
  email: "li@x.cn",
  displayName: "李老师",
  pool: "biz",
  status: "active",
  createdAt: "2026-09-01T00:00:00Z",
  memberships: [],
};

let mounted: UiMounted;

beforeEach(() => {
  mounted = createUiMount();
});

afterEach(async () => {
  await mounted.unmount();
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

async function open(user: PlatformUser = USER, save = vi.fn().mockResolvedValue({}), onSaved = vi.fn(), onClose = vi.fn()) {
  await mounted.render(<EditUserDialog user={user} save={save} onSaved={onSaved} onClose={onClose} />);
  await flushMotion();
  return { save, onSaved, onClose };
}

const field = (name: string) => $body<HTMLInputElement>(`input[name="${name}"]`);
const alertText = () => $body('[role="alert"]')?.textContent ?? "";

describe("EditUserDialog", () => {
  it("starts from the user's current values", async () => {
    await open();
    expect(field("displayName")?.value).toBe("李老师");
    expect(field("email")?.value).toBe("li@x.cn");
  });

  it("sends only the changed fields", async () => {
    const { save, onSaved, onClose } = await open();
    await typeValue(field("email"), "new@x.cn");
    await clickEl($body("[data-save-user]"));
    expect(save).toHaveBeenCalledWith("u-1", { email: "new@x.cn" });
    expect(onSaved).toHaveBeenCalledWith(USER);
    expect(onClose).toHaveBeenCalled();
  });

  it("can change the display name alone", async () => {
    const { save } = await open();
    await typeValue(field("displayName"), " 新名字 ");
    await clickEl($body("[data-save-user]"));
    expect(save).toHaveBeenCalledWith("u-1", { displayName: "新名字" });
  });

  it("refuses an empty name, a bad email, the placeholder domain and a no-op without calling save", async () => {
    const { save } = await open();
    await typeValue(field("displayName"), "  ");
    await clickEl($body("[data-save-user]"));
    expect(alertText()).toContain("显示名不能为空");
    await typeValue(field("displayName"), "李老师");
    await typeValue(field("email"), "bad");
    await clickEl($body("[data-save-user]"));
    expect(alertText()).toContain("有效的邮箱");
    await typeValue(field("email"), "kid@student.invalid");
    await clickEl($body("[data-save-user]"));
    expect(alertText()).toContain("占位邮箱");
    await typeValue(field("email"), "li@x.cn");
    await clickEl($body("[data-save-user]"));
    expect(alertText()).toContain("没有修改");
    expect(save).not.toHaveBeenCalled();
  });

  it("explains email_taken and stays open", async () => {
    const save = vi.fn().mockRejectedValue(new ApiError("email_taken", 409, "server text", {}));
    const { onClose } = await open(USER, save);
    await typeValue(field("email"), "used@x.cn");
    await clickEl($body("[data-save-user]"));
    expect(alertText()).toContain("已被其他账号使用");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("lets ops replace a placeholder email with a real one", async () => {
    const placeholder = { ...USER, email: "lilei@student.invalid" };
    const { save } = await open(placeholder);
    expect($body(".edit-user-note")?.textContent).toContain("系统占位邮箱");
    await typeValue(field("email"), "lilei@example.com");
    await clickEl($body("[data-save-user]"));
    expect(save).toHaveBeenCalledWith("u-1", { email: "lilei@example.com" });
  });
});
