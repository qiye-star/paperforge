// @vitest-environment happy-dom
/**
 * 作业报表页：日期范围接线、页签切换、null 渲染（「暂无数据」/「未定价」而不是 0）、热力图格子的分级 / 无数据 / 薄弱标记。
 * 取数钩子整体换成可控假体，组件用真 @jianti/ui。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiClient from "@jianti/api-client";
import type { SchoolMastery } from "@jianti/api-client";
import { clickEl, createUiMount, flushMotion, pickOption, typeValue, type UiMounted } from "@jianti/ui/test-utils";

const h = vi.hoisted(() => ({
  useSchoolAssignments: vi.fn(),
  useSchoolReportOverview: vi.fn(),
  useSchoolReportClasses: vi.fn(),
  useSchoolReportMastery: vi.fn(),
  useSchoolReportTeachers: vi.fn(),
}));

vi.mock("@jianti/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiClient>();
  return {
    ...actual,
    useSchoolAssignments: h.useSchoolAssignments,
    useSchoolReportOverview: h.useSchoolReportOverview,
    useSchoolReportClasses: h.useSchoolReportClasses,
    useSchoolReportMastery: h.useSchoolReportMastery,
    useSchoolReportTeachers: h.useSchoolReportTeachers,
  };
});

import ReportsPage from "./ReportsPage";

const ok = (data: unknown) => ({ data, isPending: false, isError: false, isPlaceholderData: false, error: null, refetch: vi.fn() });

const buckets = (counts: number[]) =>
  [0, 60, 70, 80, 90].map((lower, index) => ({ lower, upper: lower + 10, label: `${lower}-`, count: counts[index] ?? 0 }));

function overview(patch: Record<string, unknown> = {}) {
  return {
    assignmentCount: 3,
    assignedCount: 90,
    submittedCount: 72,
    gradedCount: 60,
    completionRate: 0.8,
    averageRate: 0.7234,
    distribution: buckets([2, 8, 20, 20, 10]),
    weakTags: [{ tag: "二次函数", rate: 0.52, earned: 26, maximum: 50 }],
    ...patch,
  };
}

const classRow = (patch: Record<string, unknown> = {}) => ({
  classId: "c-1",
  name: "八(1)班",
  grade: "八年级",
  archived: false,
  studentCount: 30,
  assignmentCount: 3,
  assignedCount: 90,
  submittedCount: 72,
  gradedCount: 60,
  completionRate: 0.8,
  averageRate: 0.75,
  distribution: buckets([1, 4, 10, 10, 5]),
  ...patch,
});

const cellOf = (tag: string, rate: number | null, weak = false) => ({
  tag,
  rate,
  earned: rate === null ? 0 : Math.round(rate * 20),
  maximum: rate === null ? 0 : 20,
  weak,
});

function mastery(): SchoolMastery {
  return {
    weakThreshold: 0.7,
    tags: ["二次函数", "一次函数", "几何证明"],
    rows: [
      { classId: "c-1", name: "八(1)班", cells: [cellOf("二次函数", 0.55, true), cellOf("一次函数", 0.85), cellOf("几何证明", null)] },
      { classId: "c-2", name: "八(2)班", cells: [cellOf("二次函数", null), cellOf("一次函数", 0.95), cellOf("几何证明", 0.7)] },
    ],
  };
}

let mounted: UiMounted;

function tabButton(label: string): HTMLElement {
  const hit = [...mounted.container.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => tab.textContent?.includes(label));
  if (!hit) throw new Error(`找不到页签「${label}」`);
  return hit;
}

beforeEach(() => {
  mounted = createUiMount();
  h.useSchoolReportOverview.mockReturnValue(ok(overview()));
  h.useSchoolAssignments.mockReturnValue(
    ok({
      items: [
        {
          id: "a-1",
          title: "一次函数周测",
          status: "published",
          createdAt: "2026-09-20T02:00:00Z",
          dueAt: null,
          assignedCount: 30,
          submittedCount: 24,
          gradedCount: 20,
          completionRate: 0.8,
          teacher: { id: "u-1", name: "王老师" },
          classes: [{ id: "c-1", name: "八(1)班" }],
        },
      ],
      pagination: { page: 1, pageSize: 10, total: 1, pageCount: 1 },
    }),
  );
  h.useSchoolReportClasses.mockReturnValue(ok({ items: [classRow(), classRow({ classId: "c-2", name: "八(2)班" })] }));
  h.useSchoolReportMastery.mockReturnValue(ok(mastery()));
  h.useSchoolReportTeachers.mockReturnValue(ok({ items: [] }));
});

afterEach(async () => {
  await mounted.unmount();
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("ReportsPage 总览", () => {
  it("KPI、薄弱知识点与作业列表", async () => {
    await mounted.render(<ReportsPage />);
    const text = mounted.container.textContent ?? "";
    expect(text).toContain("80%");
    expect(text).toContain("72.3%");
    expect(text).toContain("已交 72 / 应交 90 份");
    expect(text).toContain("二次函数");
    expect(text).toContain("一次函数周测");
    expect(text).toContain("王老师");
    expect(mounted.container.querySelector("[data-distribution-empty]")).toBeNull();
  });

  it("null 不当 0：无数据时 KPI 写「暂无数据」，分布图不画零高度的柱", async () => {
    h.useSchoolReportOverview.mockReturnValue(
      ok(overview({ assignedCount: 0, submittedCount: 0, gradedCount: 0, completionRate: null, averageRate: null, distribution: buckets([]), weakTags: [] })),
    );
    h.useSchoolAssignments.mockReturnValue(
      ok({ items: [], pagination: { page: 1, pageSize: 10, total: 0, pageCount: 0 } }),
    );
    await mounted.render(<ReportsPage />);
    const kpis = [...mounted.container.querySelectorAll('[data-metric="completion"], [data-metric="average"]')].map((node) => node.textContent ?? "");
    expect(kpis).toHaveLength(2);
    for (const kpi of kpis) {
      expect(kpi).toContain("暂无数据");
      expect(kpi).not.toContain("0%");
    }
    expect(mounted.container.querySelector("[data-distribution-empty]")?.textContent).toContain("暂无数据");
    expect(mounted.container.textContent).toContain("所选期间没有作业");
  });
});

describe("ReportsPage 日期范围", () => {
  const lastRange = (hook: ReturnType<typeof vi.fn>) => hook.mock.calls.at(-1)![0] as Record<string, unknown>;

  it("起止日期带北京时区进入查询；预设按钮与清除", async () => {
    await mounted.render(<ReportsPage />);
    expect(lastRange(h.useSchoolReportOverview)).toEqual({});
    await typeValue(mounted.container.querySelector('input[aria-label="开始日期"]'), "2026-09-01");
    await typeValue(mounted.container.querySelector('input[aria-label="结束日期"]'), "2026-09-30");
    expect(lastRange(h.useSchoolReportOverview)).toEqual({
      since: "2026-09-01T00:00:00+08:00",
      until: "2026-09-30T23:59:59.999+08:00",
    });
    expect(h.useSchoolAssignments.mock.calls.at(-1)![0]).toMatchObject({ page: 1, pageSize: 10, since: "2026-09-01T00:00:00+08:00" });
    const all = [...mounted.container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "全部时间")!;
    await clickEl(all);
    expect(lastRange(h.useSchoolReportOverview)).toEqual({});
  });

  it("起止颠倒：提示且沿用上一次合法范围，不发新请求", async () => {
    await mounted.render(<ReportsPage />);
    await typeValue(mounted.container.querySelector('input[aria-label="开始日期"]'), "2026-09-01");
    const before = lastRange(h.useSchoolReportOverview);
    await typeValue(mounted.container.querySelector('input[aria-label="结束日期"]'), "2026-08-01");
    expect(mounted.container.textContent).toContain("开始日期晚于结束日期");
    expect(lastRange(h.useSchoolReportOverview)).toEqual(before);
  });
});

describe("ReportsPage 班级与教师", () => {
  it("班级表：完成率 / 平均得分率 null 显示「暂无数据」，不画 0% 的条", async () => {
    h.useSchoolReportClasses.mockReturnValue(
      ok({ items: [classRow({ assignedCount: 0, submittedCount: 0, gradedCount: 0, completionRate: null, averageRate: null, distribution: buckets([]) })] }),
    );
    await mounted.render(<ReportsPage />);
    await clickEl(tabButton("班级"));
    await flushMotion();
    const row = mounted.container.querySelector("table tbody tr")!;
    expect((row.textContent?.match(/暂无数据/g) ?? []).length).toBe(3);
    expect(row.querySelector(".report-ratebar")).toBeNull();
    expect(row.textContent).not.toContain("0%");
  });

  it("班级表有数据：条与百分比", async () => {
    await mounted.render(<ReportsPage />);
    await clickEl(tabButton("班级"));
    await flushMotion();
    const first = mounted.container.querySelector("table tbody tr")!;
    expect(first.textContent).toContain("八(1)班");
    expect(first.textContent).toContain("80%");
    expect(first.textContent).toContain("75%");
    expect(first.querySelectorAll(".report-ratebar")).toHaveLength(2);
  });

  it("教师表：费用 null 显示「未定价」，0 元显示 ¥0.00", async () => {
    const teacher = (patch: Record<string, unknown>) => ({
      userId: "u-1",
      name: "王老师",
      role: "teacher",
      status: "active",
      uploadCount: 2,
      bankedQuestionCount: 30,
      paperCount: 1,
      assignmentCount: 0,
      modelCallCount: 0,
      modelCostCny: null,
      ...patch,
    });
    h.useSchoolReportTeachers.mockReturnValue(
      ok({ items: [teacher({}), teacher({ userId: "u-2", name: "李老师", modelCostCny: 0, status: "disabled" })] }),
    );
    await mounted.render(<ReportsPage />);
    await clickEl(tabButton("教师使用"));
    await flushMotion();
    const rows = [...mounted.container.querySelectorAll("table tbody tr")];
    expect(rows[0]?.textContent).toContain("未定价");
    expect(rows[1]?.textContent).toContain("¥0.00");
    expect(rows[1]?.textContent).toContain("已停用");
  });
});

describe("ReportsPage 知识点掌握热力图", () => {
  async function openMastery() {
    await mounted.render(<ReportsPage />);
    await clickEl(tabButton("知识点掌握"));
    await flushMotion();
  }
  const heatCells = () => [...mounted.container.querySelectorAll<HTMLElement>(".heat-cell")];

  it("null 格是斜纹空格：无文字、提示「暂无数据」、不带色阶与薄弱标记", async () => {
    await openMastery();
    const empties = heatCells().filter((node) => node.dataset.heat === "empty");
    expect(empties).toHaveLength(2);
    for (const node of empties) {
      expect(node.textContent).toBe("");
      expect(node.getAttribute("title")).toContain("暂无数据");
      expect(node.hasAttribute("data-weak")).toBe(false);
      expect(node.querySelector("rect")?.getAttribute("fill")).toBe("url(#mastery-hatch)");
    }
    expect(mounted.container.querySelector("#mastery-hatch")).not.toBeNull();
  });

  it("有数据的格：色阶映射与文字；薄弱格带标记，其余没有", async () => {
    await openMastery();
    const by = (row: string, tag: string) => {
      const rowNode = mounted.container.querySelector(`[data-heat-row="${row}"]`)!;
      const index = ["二次函数", "一次函数", "几何证明"].indexOf(tag);
      return rowNode.querySelectorAll<HTMLElement>(".heat-cell")[index]!;
    };
    expect(by("c-1", "二次函数")).toMatchObject({ textContent: "55%" });
    expect(by("c-1", "二次函数").dataset.heat).toBe("L1");
    expect(by("c-1", "二次函数").dataset.weak).toBe("true");
    expect(by("c-1", "一次函数").dataset.heat).toBe("L3");
    expect(by("c-1", "一次函数").hasAttribute("data-weak")).toBe(false);
    expect(by("c-2", "一次函数").dataset.heat).toBe("L4");
    // 恰好等于阈值 0.7：不薄弱，落在第 3 级
    expect(by("c-2", "几何证明").dataset.heat).toBe("L2");
    expect(by("c-2", "几何证明").hasAttribute("data-weak")).toBe(false);
    expect(heatCells().filter((node) => node.dataset.weak === "true")).toHaveLength(1);
    expect(by("c-1", "二次函数").getAttribute("title")).toContain("需要任课教师关注");
  });

  it("班级选择进入查询；没有可画的数据时给「暂无数据」空态", async () => {
    await openMastery();
    expect(h.useSchoolReportMastery.mock.calls.at(-1)![0]).toEqual({});
    await pickOption("选择班级", "八(2)班");
    expect(h.useSchoolReportMastery.mock.calls.at(-1)![0]).toEqual({ classId: "c-2" });

    h.useSchoolReportMastery.mockReturnValue(ok({ weakThreshold: 0.7, tags: [], rows: [{ classId: "c-1", name: "八(1)班", cells: [] }] }));
    await mounted.render(<ReportsPage />);
    expect(mounted.container.querySelector(".heat-grid")).toBeNull();
    expect(mounted.container.textContent).toContain("暂无数据");
  });
});
