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
