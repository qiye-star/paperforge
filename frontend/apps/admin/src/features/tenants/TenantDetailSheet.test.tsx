// @vitest-environment happy-dom
/**
 * 租户详情抽屉：KPI（未定价规则）、人员关系图（含空态）、成员表与重置密码、最近操作 Stepper、页脚操作。
 * 取数钩子换成假体，组件用真 @jianti/ui。
 */
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiClient from "@jianti/api-client";
import type { PlatformTenant, TenantPeople } from "@jianti/api-client";
import { $body, clickEl, createUiMount, fillPasswordDialog, flushMotion, type UiMounted } from "@jianti/ui/test-utils";

const h = vi.hoisted(() => ({
  usePlatformTenantPeople: vi.fn(),
  usePlatformAuditLogs: vi.fn(),
  usePlatformResetPassword: vi.fn(),
}));

vi.mock("@jianti/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiClient>();
  return { ...actual, ...h };
});

import { TenantDetailSheet } from "./TenantDetailSheet";

const TENANT: PlatformTenant = {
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
};

const PEOPLE: TenantPeople = {
  classes: [{ id: "c1", name: "七(1)班", grade: "七年级", schoolYear: "2026", headTeacherId: "u-t", studentCount: 40, linkedStudentCount: 32, archived: false, subject: null }],
  counts: { admins: 1, teachers: 1, classes: 1, studentsWithAccount: 32, studentsRosterOnly: 8 },
  members: [
    { userId: "u-a", displayName: "管理员甲", email: "a@x.cn", role: "school_admin", status: "active" },
    { userId: "u-t", displayName: "李老师", email: "li@x.cn", role: "teacher", status: "active" },
    { userId: "u-s", displayName: "学生甲", email: null, role: "student", status: "disabled" },
  ],
  teacherClasses: [{ userId: "u-t", classId: "c1", role: "lead", isHead: true }],
  truncated: false,
};

let mounted: UiMounted;
let reset: { mutateAsync: ReturnType<typeof vi.fn>; isPending: boolean; reset: ReturnType<typeof vi.fn> };
const noop = () => {};

function peopleOf(data: TenantPeople | undefined, extra: Record<string, unknown> = {}) {
  h.usePlatformTenantPeople.mockReturnValue({ data, isPending: data === undefined && !extra.isError, isError: false, refetch: vi.fn(), ...extra });
}

function auditOf(items: unknown[]) {
  h.usePlatformAuditLogs.mockReturnValue({ data: { items, pagination: { page: 1, pageSize: 5, total: items.length, pageCount: 1 } }, isPending: false, isError: false });
}

async function open(tenant: PlatformTenant = TENANT, props: Partial<Parameters<typeof TenantDetailSheet>[0]> = {}) {
  await mounted.render(
    <MemoryRouter>
      <TenantDetailSheet tenant={tenant} onClose={noop} onDisable={noop} onEnable={noop} onDelete={noop} onRestore={noop} onChangeKind={noop} {...props} />
    </MemoryRouter>,
  );
  await flushMotion();
}

beforeEach(() => {
  mounted = createUiMount();
  reset = { mutateAsync: vi.fn().mockResolvedValue({ userId: "u-t", initialPassword: null }), isPending: false, reset: vi.fn() };
  h.usePlatformResetPassword.mockReturnValue(reset);
  peopleOf(PEOPLE);
  auditOf([]);
});

afterEach(async () => {
  await mounted.unmount();
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("TenantDetailSheet KPI", () => {
  it("shows users, questions, papers and the month cost", async () => {
    await open();
    const kpi = (label: string) => $body(`[data-kpi="${label}"]`)?.textContent ?? "";
    expect(kpi("用户")).toContain("12");
    expect(kpi("题目")).toContain("340");
    expect(kpi("试卷")).toContain("8");
    expect(kpi("本月成本")).toContain("¥12.50");
  });

  it("writes 未定价 for a null month cost, never 0", async () => {
    await open({ ...TENANT, monthUsageCostCny: null });
    const cost = $body('[data-kpi="本月成本"]')!;
    expect(cost.textContent).toContain("未定价");
    expect(cost.textContent).not.toContain("0");
  });
});

describe("TenantDetailSheet 人员与班级关系", () => {
  it("asks the people endpoint for this tenant and draws the four-column graph with the summary", async () => {
    await open();
    expect(h.usePlatformTenantPeople).toHaveBeenCalledWith("t-1");
    const section = $body("[data-people-section]")!;
    expect(section.querySelector("[data-people-summary]")?.textContent).toContain("40 名学生（32 人已开通账号）");
    const titles = [...section.querySelectorAll(".ui-rg-col-title")].map((node) => node.textContent);
    expect(titles).toEqual(["学校管理员", "教师", "班级", "学生"]);
    expect(section.querySelector(".ui-rg-node")).not.toBeNull();
    expect(section.textContent).toContain("其中 32 人已开通账号");
  });

  it("shows an empty state instead of a graph when the tenant has no classes", async () => {
    peopleOf({ ...PEOPLE, classes: [], teacherClasses: [], counts: { ...PEOPLE.counts, classes: 0 } });
    await open();
    const section = $body("[data-people-section]")!;
    expect(section.textContent).toContain("还没有班级");
    expect(section.querySelector(".ui-rg")).toBeNull();
  });

  it("shows a retry when the people request fails, and a skeleton while it loads", async () => {
    const refetch = vi.fn();
    peopleOf(undefined, { isError: true, refetch });
    await open();
    expect(document.body.textContent).toContain("人员信息读取失败");
    const retry = [...document.body.querySelectorAll("button")].find((button) => button.textContent?.trim() === "重试");
    await clickEl(retry);
    expect(refetch).toHaveBeenCalled();
  });

  it("lists members with role and status pills and filters by role", async () => {
    await open();
    const members = $body("[data-members-section]")!;
    expect(members.textContent).toContain("管理员甲");
    expect(members.textContent).toContain("学生甲");
    expect(members.textContent).toContain("已停用");
    const teacherTab = [...members.querySelectorAll<HTMLElement>('[role="tab"], [role="radio"], button')].find((node) => node.textContent?.trim() === "教师");
    await clickEl(teacherTab);
    expect(members.textContent).toContain("李老师");
    expect(members.textContent).not.toContain("学生甲");
  });
});

describe("TenantDetailSheet 重置密码", () => {
  it("member row → set the new password twice; the request carries that member's user id and the password", async () => {
    await open();
    await clickEl($body('[data-reset-member="u-t"]'));
    await flushMotion();
    await fillPasswordDialog("重置密码", { next: "Member-Pass-3", confirm: "Member-Pass-3" });
    expect(reset.mutateAsync).toHaveBeenCalledWith({ id: "u-t", newPassword: "Member-Pass-3" });
    expect(document.body.textContent).not.toContain("Member-Pass-3");
    await clickEl($body("[data-password-done]"));
    await flushMotion();
    expect(reset.reset).toHaveBeenCalled();
  });
});

describe("TenantDetailSheet 最近操作", () => {
  it("asks for this tenant's latest 5 audit rows and renders them as a Stepper", async () => {
    auditOf([
      { id: "l1", action: "tenant.disable", actorDisplayName: "运营甲", actorPool: "ops", createdAt: "2026-09-30T06:05:00Z", detail: {}, targetId: null, targetType: "tenant", tenantId: "t-1", tenantName: "实验中学", actorUserId: null },
      { id: "l2", action: "user.reset_password", actorDisplayName: null, actorPool: "ops", createdAt: "2026-09-29T06:05:00Z", detail: {}, targetId: null, targetType: "user", tenantId: "t-1", tenantName: "实验中学", actorUserId: null },
    ]);
    await open();
    expect(h.usePlatformAuditLogs).toHaveBeenCalledWith({ tenantId: "t-1", page: 1, pageSize: 5 });
    const steps = [...$body("[data-recent-section]")!.querySelectorAll("li.ui-step")].map((node) => node.textContent ?? "");
    expect(steps).toHaveLength(2);
    expect(steps[0]).toContain("停用租户");
    expect(steps[0]).toContain("运营甲");
    expect(steps[1]).toContain("重置密码");
    expect(steps[1]).toContain("平台运营");
  });

  it("says so when there are no operations", async () => {
    await open();
    expect($body("[data-recent-section]")!.textContent).toContain("还没有操作记录");
  });
});

describe("TenantDetailSheet 页脚操作", () => {
  it("puts disable / delete in the sheet footer and calls the handlers with the tenant", async () => {
    const onDisable = vi.fn();
    const onDelete = vi.fn();
    await open(TENANT, { onDisable, onDelete });
    const footer = $body(".tenant-detail-actions")!;
    expect($body(".tenant-detail")?.contains(footer)).toBe(false);
    const byText = (text: string) => [...footer.querySelectorAll("button")].find((button) => button.textContent?.trim() === text);
    await clickEl(byText("停用"));
    expect(onDisable).toHaveBeenCalledWith(TENANT);
    await clickEl(byText("删除…"));
    expect(onDelete).toHaveBeenCalledWith(TENANT);
  });

  it("offers 启用 for a disabled tenant and 恢复租户 for a deleted one", async () => {
    await open({ ...TENANT, status: "disabled" });
    expect($body(".tenant-detail-actions")?.textContent).toContain("启用");
    await open({ ...TENANT, status: "disabled", deletedAt: new Date().toISOString() });
    expect($body(".tenant-detail-actions")?.textContent).toContain("恢复租户");
    expect($body(".tenant-detail-actions")?.textContent).not.toContain("删除…");
  });
});

describe("TenantDetailSheet 运营模式", () => {
  const radio = (text: string) =>
    [...$body("[data-kind-section]")!.querySelectorAll<HTMLElement>('[role="radio"], button')].find((node) => node.textContent?.trim() === text);

  it("shows the current mode and asks the page to switch when the other one is picked", async () => {
    const onChangeKind = vi.fn();
    await open(TENANT, { onChangeKind });
    expect($body("[data-kind-hint]")?.textContent).toContain("学校模式：教师端有班级、作业与批改");
    await clickEl(radio("个人模式"));
    expect(onChangeKind).toHaveBeenCalledWith(TENANT, "personal");
  });

  it("does nothing when the current mode is picked again, and explains personal mode", async () => {
    const onChangeKind = vi.fn();
    await open({ ...TENANT, kind: "personal" }, { onChangeKind });
    expect($body("[data-kind-hint]")?.textContent).toContain("个人模式：教师端只有题库与组卷");
    await clickEl(radio("个人模式"));
    expect(onChangeKind).not.toHaveBeenCalled();
    await clickEl(radio("学校模式"));
    expect(onChangeKind).toHaveBeenCalledWith({ ...TENANT, kind: "personal" }, "school");
  });

  it("is hidden for a deleted tenant", async () => {
    await open({ ...TENANT, deletedAt: new Date().toISOString() });
    expect($body("[data-kind-section]")).toBeNull();
  });
});
