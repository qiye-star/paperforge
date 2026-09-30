// @vitest-environment happy-dom
/** 概览：运营版读租户 / 用户总数（pageSize=1 读 pagination.total），校管版走占位分支。 */
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiClient from "@jianti/api-client";
import { createUiMount, type UiMounted } from "@jianti/ui/test-utils";

const h = vi.hoisted(() => ({
  usePlatformTenants: vi.fn(),
  usePlatformUsers: vi.fn(),
  useSchoolOverview: vi.fn(),
  useSchoolMembers: vi.fn(),
  useQuotaStatus: vi.fn(),
  usePlatformHealth: vi.fn(),
  usePlatformQuotas: vi.fn(),
  useSchoolQuestionPool: vi.fn(),
  audience: { current: "ops" as "ops" | "school" | null },
}));

vi.mock("@jianti/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiClient>();
  return {
    ...actual,
    usePlatformTenants: h.usePlatformTenants,
    usePlatformUsers: h.usePlatformUsers,
    useSchoolOverview: h.useSchoolOverview,
    useSchoolMembers: h.useSchoolMembers,
    useQuotaStatus: h.useQuotaStatus,
    usePlatformHealth: h.usePlatformHealth,
    usePlatformQuotas: h.usePlatformQuotas,
    useSchoolQuestionPool: h.useSchoolQuestionPool,
  };
});
vi.mock("../../audience", () => ({ useAudience: () => h.audience.current }));

import OverviewPage from "./OverviewPage";

let mounted: UiMounted;
beforeEach(() => {
  mounted = createUiMount();
  h.audience.current = "ops";
  h.useSchoolOverview.mockReturnValue({ isPending: true, isError: false });
  h.useSchoolMembers.mockReturnValue({ isPending: true, isError: false });
  h.useQuotaStatus.mockReturnValue({ isPending: true, isError: false });
  h.usePlatformHealth.mockReturnValue({ data: { status: "ok" }, isPending: false, isError: false });
  h.usePlatformQuotas.mockReturnValue({ data: { items: [], pagination: { page: 1, pageSize: 100, total: 0, pageCount: 0 } }, isPending: false, isError: false });
  h.useSchoolQuestionPool.mockReturnValue({ data: { items: [], pagination: { page: 1, pageSize: 1, total: 0, pageCount: 0 } }, isPending: false, isError: false });
});
afterEach(async () => {
  await mounted.unmount();
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

const page = (total: number) => ({ data: { items: [], pagination: { page: 1, pageSize: 1, total, pageCount: total } }, isPending: false, isError: false });

describe("OverviewPage", () => {
  it("shows tenant and user counts for ops, asking each count with its own status filter", async () => {
    h.usePlatformTenants.mockImplementation((query: { status?: string }) => (query.status === "active" ? page(5) : query.status === "disabled" ? page(2) : page(7)));
    h.usePlatformUsers.mockReturnValue(page(41));
    await mounted.render(
      <MemoryRouter>
        <OverviewPage />
      </MemoryRouter>,
    );
    const values = [...mounted.container.querySelectorAll(".overview-metric-value")].map((node) => node.textContent);
    expect(values).toEqual(["7", "5", "2", "41"]);
  });

  it("the ops page carries page-shell and shows nothing to do when health is fine and nothing is blocked or pending", async () => {
    h.usePlatformTenants.mockReturnValue(page(1));
    h.usePlatformUsers.mockReturnValue(page(1));
    await mounted.render(
      <MemoryRouter>
        <OverviewPage />
      </MemoryRouter>,
    );
    expect(mounted.container.querySelector(".page-shell.overview-page")).not.toBeNull();
    expect(mounted.container.querySelector("[data-attention-clear]")?.textContent).toContain("没有需要处理的事项");
    expect(mounted.container.querySelector("[data-attention-item]")).toBeNull();
  });

  it("lists real human-action items: red circle for failed health and blocking quotas, neutral for pending adoption", async () => {
    h.usePlatformTenants.mockReturnValue(page(1));
    h.usePlatformUsers.mockReturnValue(page(1));
    h.usePlatformHealth.mockReturnValue({ data: { status: "down" }, isPending: false, isError: false });
    h.usePlatformQuotas.mockReturnValue({
      data: {
        items: [
          { tenantId: "t-1", onExceed: "block", breaches: [{ limitName: "max_pages", blocking: true }] },
          { tenantId: "t-2", onExceed: "warn", breaches: [{ limitName: "max_pages", blocking: false }] },
        ],
        pagination: { page: 1, pageSize: 100, total: 2, pageCount: 1 },
      },
      isPending: false,
      isError: false,
    });
    h.useSchoolQuestionPool.mockReturnValue({ data: { items: [], pagination: { page: 1, pageSize: 1, total: 5, pageCount: 5 } }, isPending: false, isError: false });
    await mounted.render(
      <MemoryRouter>
        <OverviewPage />
      </MemoryRouter>,
    );
    expect(h.useSchoolQuestionPool).toHaveBeenCalledWith({ page: 1, pageSize: 1, adopted: false });
    const kinds = Object.fromEntries([...mounted.container.querySelectorAll("[data-attention-item]")].map((li) => [li.getAttribute("data-attention-item"), li.getAttribute("data-attention-kind")]));
    expect(kinds).toEqual({ health: "attention", quota: "attention", adoption: "queued" });
    const quota = mounted.container.querySelector('[data-attention-item="quota"]')!;
    expect(quota.textContent).toContain("1 个租户正被配额阻断");
    expect(quota.querySelector('a[href="/quotas"]')).not.toBeNull();
    expect(mounted.container.querySelector('[data-attention-item="adoption"]')?.textContent).toContain("5 道校本共享题待采纳");
  });

  it("does not request platform data for school admins", async () => {
    h.audience.current = "school";
    await mounted.render(
      <MemoryRouter>
        <OverviewPage />
      </MemoryRouter>,
    );
    expect(h.usePlatformTenants).not.toHaveBeenCalled();
    expect(h.usePlatformUsers).not.toHaveBeenCalled();
  });
});

const OVERVIEW = {
  assignmentCount: 4,
  assignedCount: 120,
  submittedCount: 90,
  gradedCount: 80,
  completionRate: 0.75,
  averageRate: 0.8123,
  distribution: [],
  weakTags: [
    { tag: "函数", earned: 10, maximum: 40, rate: 0.25 },
    { tag: "几何", earned: 30, maximum: 40, rate: 0.75 },
    { tag: "概率", earned: 0, maximum: 0, rate: null },
  ],
};

async function renderSchool() {
  h.audience.current = "school";
  await mounted.render(
    <MemoryRouter>
      <OverviewPage />
    </MemoryRouter>,
  );
}

const text = () => mounted.container.textContent ?? "";

describe("OverviewPage school branch", () => {
  it("shows completion, average, assignment, member counts and the weakest tags first", async () => {
    h.useSchoolOverview.mockReturnValue({ data: OVERVIEW, isPending: false, isError: false });
    h.useSchoolMembers.mockReturnValue({ data: { items: [], pagination: { page: 1, pageSize: 1, total: 12, pageCount: 12 } }, isPending: false, isError: false });
    h.useQuotaStatus.mockReturnValue({ data: { quotas: [] }, isPending: false, isError: false });
    await renderSchool();
    const values = [...mounted.container.querySelectorAll(".overview-metric-value")].map((node) => node.textContent);
    expect(values).toEqual(["75.0%", "81.2%", "4", "12", "不限"]);
    const weak = [...mounted.container.querySelectorAll(".overview-weak li")].map((li) => li.textContent);
    expect(weak).toEqual(["函数25.0%", "几何75.0%"]);
    expect(h.usePlatformTenants).not.toHaveBeenCalled();
  });

  it("writes 暂无数据 instead of 0 when rates are null and there are no assignments", async () => {
    h.useSchoolOverview.mockReturnValue({
      data: { ...OVERVIEW, assignmentCount: 0, assignedCount: 0, submittedCount: 0, gradedCount: 0, completionRate: null, averageRate: null, weakTags: [] },
      isPending: false,
      isError: false,
    });
    await renderSchool();
    const values = [...mounted.container.querySelectorAll(".overview-metric-value")].map((node) => node.textContent);
    expect(values.slice(0, 2)).toEqual(["暂无数据", "暂无数据"]);
    expect(text()).not.toContain("0.0%");
    expect(text()).toContain("本校还没有布置过作业");
    expect(mounted.container.querySelector(".overview-panel")?.textContent).toContain("暂无数据");
  });

  it("flags a blocking quota with the warning tone", async () => {
    h.useSchoolOverview.mockReturnValue({ data: OVERVIEW, isPending: false, isError: false });
    h.useQuotaStatus.mockReturnValue({
      data: { quotas: [{ period: "day", breaches: [{ limitName: "max_pages", blocking: true }] }] },
      isPending: false,
      isError: false,
    });
    await renderSchool();
    expect(text()).toContain("已暂停");
    expect(mounted.container.querySelector(".overview-metric.is-warn")).not.toBeNull();
  });
});
