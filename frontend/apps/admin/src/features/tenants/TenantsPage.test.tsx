// @vitest-environment happy-dom
/**
 * 租户管理页：过滤接线、已删除行置灰 + 恢复窗口、软删除输入名称确认、停用确认、错误码文案。
 * 数据钩子用 vi.mock 替换（同 teacher 测试），挂载用 createUiMount + MemoryRouter。
 */
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiClient from "@jianti/api-client";
import { ApiError, type PlatformTenant } from "@jianti/api-client";
import { $body, clickEl, createUiMount, flushMotion, pickOption, typeValue, type UiMounted } from "@jianti/ui/test-utils";

const h = vi.hoisted(() => ({
  usePlatformTenants: vi.fn(),
  useCreatePlatformTenant: vi.fn(),
  useDisablePlatformTenant: vi.fn(),
  useEnablePlatformTenant: vi.fn(),
  useSoftDeletePlatformTenant: vi.fn(),
  useRestorePlatformTenant: vi.fn(),
  useUpdatePlatformTenant: vi.fn(),
  usePlatformTenantPeople: vi.fn(),
  usePlatformAuditLogs: vi.fn(),
  usePlatformResetPassword: vi.fn(),
}));

vi.mock("@jianti/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiClient>();
  return { ...actual, ...h };
});

import TenantsPage from "./TenantsPage";

const DAY = 24 * 60 * 60 * 1000;

function tenant(patch: Partial<PlatformTenant>): PlatformTenant {
  return {
    id: "t-1",
    name: "实验中学",
    kind: "school",
    status: "active",
    createdAt: "2026-09-01T00:00:00Z",
    deletedAt: null,
    userCount: 12,
    questionCount: 340,
    paperCount: 8,
    monthUsageCostCny: "12.5",
    ...patch,
  };
}

function mutation(result: unknown = undefined) {
  return { mutateAsync: vi.fn().mockResolvedValue(result), isPending: false, reset: vi.fn() };
}

let mounted: UiMounted;
let restore: ReturnType<typeof mutation>;
let softDelete: ReturnType<typeof mutation>;
let disable: ReturnType<typeof mutation>;
let enable: ReturnType<typeof mutation>;
let update: ReturnType<typeof mutation>;

function listOf(items: PlatformTenant[]) {
  h.usePlatformTenants.mockReturnValue({
    data: { items, pagination: { page: 1, pageSize: 20, total: items.length, pageCount: 1 } },
    isPending: false,
    isError: false,
    isPlaceholderData: false,
    refetch: vi.fn(),
  });
}

const lastQuery = () => h.usePlatformTenants.mock.calls.at(-1)![0] as Record<string, unknown>;

async function renderPage() {
  await mounted.render(
    <MemoryRouter>
      <TenantsPage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  mounted = createUiMount();
  restore = mutation(tenant({}));
  softDelete = mutation(tenant({}));
  disable = mutation(tenant({ status: "disabled" }));
  enable = mutation(tenant({}));
  update = mutation(tenant({ kind: "personal" }));
  h.useUpdatePlatformTenant.mockReturnValue(update);
  h.useCreatePlatformTenant.mockReturnValue(mutation());
  h.useDisablePlatformTenant.mockReturnValue(disable);
  h.useEnablePlatformTenant.mockReturnValue(enable);
  h.useSoftDeletePlatformTenant.mockReturnValue(softDelete);
  h.useRestorePlatformTenant.mockReturnValue(restore);
  h.usePlatformTenantPeople.mockReturnValue({ data: undefined, isPending: true, isError: false, refetch: vi.fn() });
  h.usePlatformAuditLogs.mockReturnValue({ data: { items: [], pagination: { page: 1, pageSize: 5, total: 0, pageCount: 0 } }, isPending: false, isError: false });
  h.usePlatformResetPassword.mockReturnValue(mutation());
  listOf([tenant({})]);
});

afterEach(async () => {
  await mounted.unmount();
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

function buttonByText(root: ParentNode, text: string): HTMLButtonElement {
  const hit = [...root.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === text);
  if (!hit) throw new Error(`找不到按钮「${text}」`);
  return hit;
}

describe("TenantsPage create", () => {
  it("resets the create mutation when the result dialog closes, so the one-time password leaves the cache", async () => {
    const create = mutation({
      tenant: tenant({ id: "t-new", name: "新学校", userCount: 0 }),
      invitation: { id: "i-1", email: "admin@x.cn", role: "school_admin", status: "pending", expiresAt: "2026-10-30T00:00:00Z" },
      initialPassword: "Once-Pass-9",
    });
    h.useCreatePlatformTenant.mockReturnValue(create);
    await renderPage();
    await clickEl(buttonByText(mounted.container, "创建租户"));
    await flushMotion();
    await typeValue($body('input[name="name"]'), "新学校");
    await typeValue($body('input[name="adminEmail"]'), "admin@x.cn");
    await clickEl($body('button[type="submit"][form="create-tenant-form"]'));
    await flushMotion();
    expect(document.body.textContent).toContain("Once-Pass-9");
    expect(create.reset).not.toHaveBeenCalled();

    await clickEl($body("[data-secret-ack]"));
    await flushMotion();
    expect(create.reset).toHaveBeenCalled();
    expect(document.body.textContent).not.toContain("Once-Pass-9");
  });
});

describe("TenantsPage filters", () => {
  it("passes q / status / kind / includeDeleted to the query and resets to page 1", async () => {
    await renderPage();
    expect(lastQuery()).toMatchObject({ page: 1, pageSize: 20, includeDeleted: false });
    expect(lastQuery().status).toBeUndefined();

    await clickEl(buttonByText(mounted.container, "已停用"));
    expect(lastQuery().status).toBe("disabled");

    await pickOption("按类型筛选", "学校");
    expect(lastQuery().kind).toBe("school");

    await clickEl(mounted.container.querySelector('[role="checkbox"]'));
    expect(lastQuery().includeDeleted).toBe(true);

    await typeValue(mounted.container.querySelector('input[aria-label="搜索租户名称"]'), " 实验 ");
    await clickEl(buttonByText(mounted.container, "搜索"));
    expect(lastQuery().q).toBe("实验");
  });
});

describe("TenantsPage rows", () => {
  it("greys deleted rows and offers 恢复 only inside the 90-day window", async () => {
    const recent = new Date(Date.now() - 10 * DAY).toISOString();
    const expired = new Date(Date.now() - 120 * DAY).toISOString();
    listOf([
      tenant({ id: "t-a", name: "刚删的", status: "disabled", deletedAt: recent }),
      tenant({ id: "t-b", name: "过期的", status: "disabled", deletedAt: expired }),
    ]);
    await renderPage();

    expect(mounted.container.querySelectorAll(".tenant-cell.is-deleted").length).toBeGreaterThan(0);
    expect(mounted.container.textContent).toContain("已过恢复期");
    const restoreButtons = [...mounted.container.querySelectorAll("button")].filter((button) => button.textContent?.trim() === "恢复");
    expect(restoreButtons).toHaveLength(1);

    await clickEl(restoreButtons[0]);
    expect(restore.mutateAsync).toHaveBeenCalledWith("t-a");
  });

  it("shows a disabled tenant with the amber pill, not a red one", async () => {
    listOf([tenant({ status: "disabled" })]);
    await renderPage();
    const pill = mounted.container.querySelector(".pill");
    expect(pill?.textContent).toBe("已停用");
    expect(pill?.className).toContain("orange");
  });

  it("maps an error from restore to Chinese copy", async () => {
    const recent = new Date(Date.now() - 10 * DAY).toISOString();
    listOf([tenant({ deletedAt: recent, status: "disabled" })]);
    restore.mutateAsync.mockRejectedValue(new ApiError("tenant_restore_window_passed", 409, "server text", {}));
    await renderPage();
    await clickEl(buttonByText(mounted.container, "恢复"));
    const alert = mounted.container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("90 天恢复期");
  });
});

describe("TenantsPage detail sheet", () => {
  async function openDetail() {
    await renderPage();
    await clickEl(mounted.container.querySelector("tr.is-clickable"));
    await flushMotion();
  }

  it("shows counts, monthly cost and a quotas link", async () => {
    await openDetail();
    const detail = $body(".tenant-sheet");
    expect(detail?.textContent).toContain("340");
    expect(detail?.textContent).toContain("¥12.50");
    expect(detail?.querySelector('a[href="/quotas?tenantId=t-1"]')).not.toBeNull();
  });

  it("requires typing the tenant name before soft-deleting, and sends confirmName", async () => {
    await openDetail();
    await clickEl(buttonByText($body(".tenant-sheet")!, "删除…"));
    await flushMotion();

    const confirm = () => $body<HTMLButtonElement>('.tenant-dialog [data-dialog-confirm]');
    expect(confirm()?.disabled).toBe(true);
    expect(document.body.textContent).toContain("90 天");

    await typeValue($body('.tenant-dialog [data-dialog-input]'), "实验中");
    expect(confirm()?.disabled).toBe(true);
    await typeValue($body('.tenant-dialog [data-dialog-input]'), "实验中学");
    expect(confirm()?.disabled).toBe(false);

    await clickEl(confirm());
    expect(softDelete.mutateAsync).toHaveBeenCalledWith({ tenantId: "t-1", confirmName: "实验中学" });
  });

  it("shows tenant_name_mismatch from the server inside the delete dialog", async () => {
    softDelete.mutateAsync.mockRejectedValue(new ApiError("tenant_name_mismatch", 422, "server text", {}));
    await openDetail();
    await clickEl(buttonByText($body(".tenant-sheet")!, "删除…"));
    await flushMotion();
    await typeValue($body('.tenant-dialog [data-dialog-input]'), "实验中学");
    await clickEl($body('.tenant-dialog [data-dialog-confirm]'));
    await flushMotion();
    const alert = [...document.body.querySelectorAll('.tenant-dialog [role="alert"]')].map((node) => node.textContent).join("");
    expect(alert).toContain("名称与租户名称不一致");
  });

  it("asks for confirmation before disabling, and enables without one", async () => {
    await openDetail();
    await clickEl(buttonByText($body(".tenant-sheet")!, "停用"));
    await flushMotion();
    expect(disable.mutateAsync).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("全部用户将无法登录");
    await clickEl($body("[data-dialog-confirm]"));
    expect(disable.mutateAsync).toHaveBeenCalledWith("t-1");
  });

  it("enables a disabled tenant directly", async () => {
    listOf([tenant({ status: "disabled" })]);
    await openDetail();
    await clickEl(buttonByText($body(".tenant-sheet")!, "启用"));
    expect(enable.mutateAsync).toHaveBeenCalledWith("t-1");
  });

  it("switching to personal mode asks first, then sends {kind}; cancelling sends nothing", async () => {
    await openDetail();
    const personal = () => buttonByText($body("[data-kind-section]")!, "个人模式");
    await clickEl(personal());
    await flushMotion();
    expect(document.body.textContent).toContain("不再显示班级、作业与批改入口");
    expect(update.mutateAsync).not.toHaveBeenCalled();
    await clickEl($body("[data-dialog-cancel]"));
    await flushMotion();
    expect(update.mutateAsync).not.toHaveBeenCalled();

    await clickEl(personal());
    await flushMotion();
    await clickEl($body("[data-dialog-confirm]"));
    expect(update.mutateAsync).toHaveBeenCalledWith({ tenantId: "t-1", body: { kind: "personal" } });
  });

  it("maps a failed mode switch to Chinese copy and keeps the sheet open", async () => {
    update.mutateAsync.mockRejectedValue(new ApiError("tenant_deleted", 409, "server text", {}));
    await openDetail();
    await clickEl(buttonByText($body("[data-kind-section]")!, "个人模式"));
    await flushMotion();
    await clickEl($body("[data-dialog-confirm]"));
    await flushMotion();
    expect($body(".tenant-sheet")?.textContent).toContain("已被删除");
  });
});

describe("TenantsPage states", () => {
  it("shows the empty state", async () => {
    listOf([]);
    await renderPage();
    expect(mounted.container.textContent).toContain("没有符合条件的租户");
  });

  it("shows an error banner with retry when the list fails", async () => {
    const refetch = vi.fn();
    h.usePlatformTenants.mockReturnValue({ data: undefined, isPending: false, isError: true, error: new TypeError("x"), isPlaceholderData: false, refetch });
    await renderPage();
    expect(mounted.container.querySelector('[role="alert"]')?.textContent).toContain("读取失败");
    await clickEl(buttonByText(mounted.container, "重试"));
    expect(refetch).toHaveBeenCalled();
  });
});
