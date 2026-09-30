// @vitest-environment happy-dom
/**
 * 创建租户对话框：一次性初始密码的呈现与清除、结果视图不可误关、错误码映射。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError, type PlatformTenantCreated } from "@jianti/api-client";
import { $body, clickEl, createUiMount, flushMotion, keyOn, typeValue, type UiMounted } from "@jianti/ui/test-utils";

import { CreateTenantDialog } from "./CreateTenantDialog";

const CREATED: PlatformTenantCreated = {
  tenant: {
    id: "t-1",
    name: "实验中学",
    kind: "school",
    status: "active",
    createdAt: "2026-09-30T00:00:00Z",
    deletedAt: null,
    userCount: 0,
    questionCount: 0,
    paperCount: 0,
    monthUsageCostCny: null,
  },
  invitation: { id: "i-1", email: "admin@x.cn", role: "school_admin", status: "pending", expiresAt: "2026-10-30T00:00:00Z" },
  initialPassword: "Once-Pass-9",
};

let mounted: UiMounted;

beforeEach(() => {
  mounted = createUiMount();
});

afterEach(async () => {
  await mounted.unmount();
  document.body.innerHTML = "";
});

async function fillAndSubmit() {
  await typeValue($body('input[name="name"]'), "实验中学");
  await typeValue($body('input[name="adminEmail"]'), "admin@x.cn");
  await clickEl($body('button[type="submit"][form="create-tenant-form"]'));
  await flushMotion();
}

describe("CreateTenantDialog", () => {
  it("shows the one-time password with a copy button and a shown-once note, then clears it on close", async () => {
    const create = vi.fn().mockResolvedValue(CREATED);
    const onClose = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    await mounted.render(<CreateTenantDialog open onClose={onClose} create={create} origin="https://jianti.example" />);
    await fillAndSubmit();

    expect(create).toHaveBeenCalledWith({ kind: "school", name: "实验中学", adminEmail: "admin@x.cn" });
    expect(document.body.textContent).toContain("Once-Pass-9");
    expect(document.body.textContent).toContain("仅显示一次");
    expect(document.body.textContent).toContain("https://jianti.example/admin/login");

    await clickEl($body('button[aria-label="复制初始密码"]'));
    expect(writeText).toHaveBeenCalledWith("Once-Pass-9");

    // 结果视图期间 Esc 不会关闭（避免误触丢密码）。
    await keyOn(document.activeElement ?? document.body, "Escape");
    await flushMotion();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Once-Pass-9");

    // 只能点「我已保存，关闭」。
    await clickEl($body("[data-created-close]"));
    expect(onClose).toHaveBeenCalledTimes(1);

    // 父级把 open 置回 false 后，密码不再存在于 DOM。
    await mounted.render(<CreateTenantDialog open={false} onClose={onClose} create={create} />);
    await flushMotion();
    expect(document.body.textContent).not.toContain("Once-Pass-9");

    // 再次打开是空白表单，不会带出上一次的结果。
    await mounted.render(<CreateTenantDialog open onClose={onClose} create={create} />);
    await flushMotion();
    expect(document.body.textContent).not.toContain("Once-Pass-9");
    expect($body<HTMLInputElement>('input[name="name"]')?.value).toBe("");
  });

  it("does not persist the password in web storage", async () => {
    const create = vi.fn().mockResolvedValue(CREATED);
    await mounted.render(<CreateTenantDialog open onClose={() => {}} create={create} />);
    await fillAndSubmit();
    const dump = JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage });
    expect(dump).not.toContain("Once-Pass-9");
  });

  it("maps casdoor_admin_unavailable to Chinese copy and keeps the form open", async () => {
    const create = vi.fn().mockRejectedValue(new ApiError("casdoor_admin_unavailable", 503, "server text", {}));
    await mounted.render(<CreateTenantDialog open onClose={() => {}} create={create} />);
    await fillAndSubmit();
    const alert = document.body.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("未配置管理凭据");
    expect(alert?.textContent).not.toContain("server text");
    expect($body('input[name="name"]')).not.toBeNull();
  });

  it("validates locally before calling the server", async () => {
    const create = vi.fn();
    await mounted.render(<CreateTenantDialog open onClose={() => {}} create={create} />);
    await typeValue($body('input[name="name"]'), "实验中学");
    await typeValue($body('input[name="adminEmail"]'), "not-an-email");
    await clickEl($body('button[type="submit"][form="create-tenant-form"]'));
    expect(create).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("有效的管理员邮箱");
  });
});
