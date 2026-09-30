// @vitest-environment happy-dom
/** 审计日志：运营 / 校管两套变体、租户过滤只在运营、动作码中文映射（未知回落原文）、详情可展开、过滤接线。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiClient from "@jianti/api-client";
import type { AuditLogItem } from "@jianti/api-client";
import { clickEl, createUiMount, findSelect, pickOption, typeValue, type UiMounted } from "@jianti/ui/test-utils";

const h = vi.hoisted(() => ({
  usePlatformAuditLogs: vi.fn(),
  useSchoolAuditLogs: vi.fn(),
  usePlatformTenants: vi.fn(),
  audience: { current: "ops" as "ops" | "school" | null },
}));

vi.mock("@jianti/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiClient>();
  return {
    ...actual,
    usePlatformAuditLogs: h.usePlatformAuditLogs,
    useSchoolAuditLogs: h.useSchoolAuditLogs,
    usePlatformTenants: h.usePlatformTenants,
  };
});
vi.mock("../../audience", () => ({ useAudience: () => h.audience.current }));

import AuditPage from "./AuditPage";
import { auditActionLabel, dayEndIso, dayStartIso } from "./auditModel";

function log(patch: Partial<AuditLogItem>): AuditLogItem {
  return {
    id: "a-1",
    tenantId: "t-1",
    tenantName: "实验中学",
    actorUserId: "u-1",
    actorDisplayName: "王管理员",
    actorPool: "biz",
    action: "member.invite",
    targetType: "invitation",
    targetId: "i-1",
    detail: { email: "l***@x.cn", role: "teacher" },
    createdAt: "2026-09-30T02:00:00Z",
    ...patch,
  };
}

const list = (items: AuditLogItem[]) => ({
  data: { items, pagination: { page: 1, pageSize: 20, total: items.length, pageCount: 1 } },
  isPending: false,
  isError: false,
  isPlaceholderData: false,
  refetch: vi.fn(),
});
const lastOps = () => h.usePlatformAuditLogs.mock.calls.at(-1)![0] as Record<string, unknown>;
const lastSchool = () => h.useSchoolAuditLogs.mock.calls.at(-1)![0] as Record<string, unknown>;

let mounted: UiMounted;
beforeEach(() => {
  mounted = createUiMount();
  h.audience.current = "ops";
  h.usePlatformAuditLogs.mockReturnValue(list([log({}), log({ id: "a-2", action: "future.thing", detail: {}, actorDisplayName: null, actorPool: "ops" })]));
  h.useSchoolAuditLogs.mockReturnValue(list([log({})]));
  h.usePlatformTenants.mockReturnValue({ data: { items: [{ id: "t-1", name: "实验中学" }], pagination: { page: 1, pageSize: 100, total: 1, pageCount: 1 } } });
});
afterEach(async () => {
  await mounted.unmount();
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("audit model", () => {
  it("maps known codes to Chinese and falls back to the raw code", () => {
    expect(auditActionLabel("member.disable")).toBe("停用成员");
    expect(auditActionLabel("tenant.soft_delete")).toBe("删除租户");
    expect(auditActionLabel("future.thing")).toBe("future.thing");
  });

  it("turns a Beijing day into an inclusive UTC range", () => {
    expect(dayStartIso("2026-09-30")).toBe("2026-09-29T16:00:00.000Z");
    expect(dayEndIso("2026-09-30")).toBe("2026-09-30T15:59:59.999Z");
    expect(dayStartIso("")).toBeUndefined();
  });
});

describe("AuditPage ops variant", () => {
  it("reads the platform endpoint, shows tenant column, Chinese labels, raw fallback and expandable detail", async () => {
    await mounted.render(<AuditPage />);
    expect(h.usePlatformAuditLogs).toHaveBeenCalled();
    expect(h.useSchoolAuditLogs).not.toHaveBeenCalled();
    const text = mounted.container.textContent ?? "";
    expect(text).toContain("租户");
    expect(text).toContain("实验中学");
    expect(text).toContain("邀请成员");
    expect(text).toContain("future.thing");
    expect(text).toContain("王管理员");
    expect(text).toContain("平台运营");
    const details = mounted.container.querySelectorAll("details.audit-detail");
    expect(details).toHaveLength(1);
    expect(details[0]!.querySelector("pre")?.textContent).toContain("l***@x.cn");
  });

  it("wires tenant, action, date range and actor filters into the query", async () => {
    await mounted.render(<AuditPage />);
    await pickOption("按租户筛选", "实验中学");
    expect(lastOps().tenantId).toBe("t-1");
    await pickOption("按操作筛选", "停用成员");
    expect(lastOps().action).toBe("member.disable");
    await typeValue(mounted.container.querySelector('input[aria-label="开始日期"]'), "2026-09-01");
    await typeValue(mounted.container.querySelector('input[aria-label="结束日期"]'), "2026-09-30");
    expect(lastOps().since).toBe("2026-08-31T16:00:00.000Z");
    expect(lastOps().until).toBe("2026-09-30T15:59:59.999Z");

    await typeValue(mounted.container.querySelector('input[aria-label="按操作人 ID 筛选"]'), "abc");
    expect(lastOps().actorUserId).toBeUndefined();
    expect(mounted.container.textContent).toContain("完整的 UUID");
    const uuid = "123e4567-e89b-12d3-a456-426614174000";
    await typeValue(mounted.container.querySelector('input[aria-label="按操作人 ID 筛选"]'), uuid);
    expect(lastOps().actorUserId).toBe(uuid);
  });
});

describe("AuditPage school variant", () => {
  it("reads the school endpoint with no tenant filter or tenant column", async () => {
    h.audience.current = "school";
    await mounted.render(<AuditPage />);
    expect(h.useSchoolAuditLogs).toHaveBeenCalled();
    expect(h.usePlatformAuditLogs).not.toHaveBeenCalled();
    expect(h.usePlatformTenants).not.toHaveBeenCalled();
    expect("tenantId" in lastSchool()).toBe(false);
    expect(() => findSelect("按租户筛选")).toThrow();
    const headers = [...mounted.container.querySelectorAll("th")].map((th) => th.textContent);
    expect(headers).not.toContain("租户");
    expect(mounted.container.textContent).toContain("邀请成员");
  });

  it("offers a retry when the list fails", async () => {
    h.audience.current = "school";
    const refetch = vi.fn();
    h.useSchoolAuditLogs.mockReturnValue({ ...list([]), data: undefined, isError: true, refetch });
    await mounted.render(<AuditPage />);
    const retry = [...mounted.container.querySelectorAll("button")].find((button) => button.textContent === "重试")!;
    await clickEl(retry);
    expect(refetch).toHaveBeenCalled();
  });
});
