import { describe, expect, it } from "vitest";

import { profileSummary, usageSummary } from "./testFixtures";
import {
  ALL_PROFILES,
  buildChart,
  colorMap,
  filteredTotals,
  monthDates,
  profileName,
  profileOptionLabel,
  recordsProfileFilter,
  resolveFilter,
  seriesValue,
  showDayTick,
  summarizeTotals,
  visibleItems,
} from "./usageSeries";

/** 配色测试专用调色板：只验证「按顺序分配、超出循环」的行为，不依赖真实颜色值。 */
const TEST_PALETTE = ["p0c", "p1c", "p2c", "p3c", "p4c", "p5c"];

const alpha = profileSummary({
  profileKey: "p-alpha",
  displayName: "主力模型",
  inputTokens: 900,
  outputTokens: 100,
  totalTokens: 1000,
  callCount: 4,
  costCny: 0.5,
  processedPages: 10,
  pricedPages: 10,
  pageCostCny: 0.4,
  averageCostPerPage: 0.04,
  todayTokens: 200,
  todayCostCny: 0.1,
});
const beta = profileSummary({
  profileKey: "p-beta",
  displayName: "轻量模型",
  model: "qwen-vl",
  inputTokens: 400,
  outputTokens: 100,
  totalTokens: 500,
  callCount: 2,
  costCny: null,
  processedPages: 5,
  pricedPages: 0,
  pageCostCny: 0,
  averageCostPerPage: null,
  todayTokens: 50,
  todayCostCny: null,
});
const gone = profileSummary({
  profileKey: "deleted:openai:gpt-4.1",
  displayName: null,
  deleted: true,
  model: "gpt-4.1",
  totalTokens: 300,
  callCount: 1,
  costCny: 0.3,
  processedPages: 2,
  pricedPages: 2,
  pageCostCny: 0.3,
  averageCostPerPage: 0.15,
});

const summary = usageSummary({
  month: "2026-09",
  items: [alpha, beta, gone],
  totals: {
    ...summarizeTotals([alpha, beta, gone]),
    // 服务端 totals 原样使用（这里故意放一个区别于重算的值，证明「全部模型」不重算）。
    totalTokens: 1800,
  },
  daily: [
    {
      date: "2026-09-02",
      items: [
        { profileKey: "p-alpha", tokens: 600, costCny: 0.3, callCount: 2 },
        { profileKey: "p-beta", tokens: 500, costCny: null, callCount: 2 },
      ],
    },
    {
      date: "2026-09-30",
      items: [
        { profileKey: "p-alpha", tokens: 400, costCny: 0.2, callCount: 2 },
        { profileKey: "deleted:openai:gpt-4.1", tokens: 300, costCny: 0.3, callCount: 1 },
      ],
    },
  ],
});

describe("名字", () => {
  it("已删除的配置统一叫「已删除的配置」，下拉里带模型名区分", () => {
    expect(profileName(alpha)).toBe("主力模型");
    expect(profileName(gone)).toBe("已删除的配置");
    expect(profileOptionLabel(gone)).toBe("已删除的配置 · gpt-4.1");
    expect(profileOptionLabel(beta)).toBe("轻量模型");
  });
});

describe("monthDates", () => {
  it("补齐整月，含闰年二月", () => {
    expect(monthDates("2026-09")).toHaveLength(30);
    expect(monthDates("2026-08")).toHaveLength(31);
    expect(monthDates("2026-02")).toHaveLength(28);
    const leap = monthDates("2028-02");
    expect(leap).toHaveLength(29);
    expect(leap[0]).toBe("2028-02-01");
    expect(leap.at(-1)).toBe("2028-02-29");
  });
});

describe("buildChart", () => {
  it("每天一行，没有调用的日子为 0", () => {
    const chart = buildChart(summary, ALL_PROFILES, "tokens");
    expect(chart.rows).toHaveLength(30);
    expect(chart.rows.map((row) => row.day)).toEqual(Array.from({ length: 30 }, (_, index) => index + 1));
    expect(chart.rows[0]?.total).toBe(0);
    expect(chart.rows[1]?.total).toBe(1100);
    expect(chart.rows[29]?.total).toBe(700);
    expect(chart.maximum).toBe(1100);
    expect(chart.hasCalls).toBe(true);
  });

  it("每个模型一条序列，用合成 dataKey（key 里的点号不会被 Recharts 当路径）", () => {
    const chart = buildChart(summary, ALL_PROFILES, "tokens");
    expect(chart.series.map((entry) => entry.dataKey)).toEqual(["s0", "s1", "s2"]);
    expect(chart.series[2]?.label).toBe("已删除的配置 · gpt-4.1");
    const lastDay = chart.rows[29];
    const deletedSeries = chart.series[2];
    expect(lastDay && deletedSeries ? seriesValue(lastDay, deletedSeries) : null).toBe(300);
  });

  it("按模型筛选只留该模型", () => {
    const chart = buildChart(summary, "p-beta", "tokens");
    expect(chart.series.map((entry) => entry.profileKey)).toEqual(["p-beta"]);
    expect(chart.rows[1]?.total).toBe(500);
    expect(chart.rows[29]?.total).toBe(0);
    expect(chart.maximum).toBe(500);
  });

  it("费用：未定价按 0 画柱，但记下哪天哪个模型未定价", () => {
    const chart = buildChart(summary, ALL_PROFILES, "cost");
    expect(chart.rows[1]?.total).toBeCloseTo(0.3);
    expect(chart.rows[1]?.unpriced).toEqual(["p-beta"]);
    expect(chart.rows[29]?.total).toBeCloseTo(0.5);
    expect(chart.rows[29]?.unpriced).toEqual([]);
    expect(chart.hasUnpriced).toBe(true);
  });

  it("只看未定价的模型时，费用最大值为 0 但仍算有调用", () => {
    const chart = buildChart(summary, "p-beta", "cost");
    expect(chart.maximum).toBe(0);
    expect(chart.hasCalls).toBe(true);
    expect(chart.hasUnpriced).toBe(true);
  });

  it("整月没有调用时 hasCalls 为 false", () => {
    const empty = usageSummary({ month: "2024-02", items: [profileSummary({ profileKey: "p1" })] });
    const chart = buildChart(empty, ALL_PROFILES, "tokens");
    expect(chart.rows).toHaveLength(29);
    expect(chart.hasCalls).toBe(false);
    expect(chart.maximum).toBe(0);
  });

  it("未知的筛选值退回全部模型", () => {
    expect(buildChart(summary, "p-missing", "tokens").series).toHaveLength(3);
  });
});

describe("配色", () => {
  it("按服务端顺序分配，超过 6 个循环", () => {
    const many = Array.from({ length: 8 }, (_, index) => profileSummary({ profileKey: `p${index}` }));
    const colors = colorMap(many, TEST_PALETTE);
    expect(colors.get("p0")).toBe(TEST_PALETTE[0]);
    expect(colors.get("p5")).toBe(TEST_PALETTE[5]);
    expect(colors.get("p6")).toBe(TEST_PALETTE[0]);
  });

  it("筛选与指标切换不改变某个模型的颜色", () => {
    const all = buildChart(summary, ALL_PROFILES, "tokens", colorMap(summary.items, TEST_PALETTE));
    const onlyBeta = buildChart(summary, "p-beta", "cost", colorMap(summary.items, TEST_PALETTE));
    expect(onlyBeta.series[0]?.color).toBe(all.series[1]?.color);
    expect(onlyBeta.series[0]?.color).toBe(TEST_PALETTE[1]);
  });
});

describe("筛选后的指标", () => {
  it("全部模型直接用服务端 totals", () => {
    expect(filteredTotals(summary, ALL_PROFILES)).toBe(summary.totals);
  });

  it("单个模型从 items 重算", () => {
    const totals = filteredTotals(summary, "p-alpha");
    expect(totals.totalTokens).toBe(1000);
    expect(totals.callCount).toBe(4);
    expect(totals.costCny).toBe(0.5);
    expect(totals.processedPages).toBe(10);
    expect(totals.averageCostPerPage).toBeCloseTo(0.04);
    expect(totals.todayTokens).toBe(200);
    expect(totals.todayCostCny).toBe(0.1);
  });

  it("没有已定价调用时费用是 null 不是 0", () => {
    const totals = filteredTotals(summary, "p-beta");
    expect(totals.costCny).toBeNull();
    expect(totals.todayCostCny).toBeNull();
    expect(totals.averageCostPerPage).toBeNull();
    expect(totals.processedPages).toBe(5);
  });

  it("summarizeTotals：每页成本 = 识题费用之和 ÷ 已定价页数之和（不是各模型均价的平均）", () => {
    const totals = summarizeTotals([alpha, beta, gone]);
    // (0.4 + 0 + 0.3) / (10 + 0 + 2)
    expect(totals.averageCostPerPage).toBeCloseTo(0.7 / 12);
    expect(totals.processedPages).toBe(17);
    expect(totals.pricedPages).toBe(12);
    expect(totals.costCny).toBeCloseTo(0.8);
  });

  it("summarizeTotals 空列表", () => {
    const totals = summarizeTotals([]);
    expect(totals.costCny).toBeNull();
    expect(totals.averageCostPerPage).toBeNull();
    expect(totals.totalTokens).toBe(0);
  });
});

describe("筛选值", () => {
  it("resolveFilter / visibleItems", () => {
    expect(resolveFilter(summary.items, "p-beta")).toBe("p-beta");
    expect(resolveFilter(summary.items, "p-missing")).toBe(ALL_PROFILES);
    expect(visibleItems(summary.items, ALL_PROFILES)).toHaveLength(3);
    expect(visibleItems(summary.items, "p-alpha").map((item) => item.profileKey)).toEqual(["p-alpha"]);
  });

  it("recordsProfileFilter：已删除的配置与全部模型都不带 modelProfileId", () => {
    expect(recordsProfileFilter(summary.items, ALL_PROFILES)).toBeUndefined();
    expect(recordsProfileFilter(summary.items, "deleted:openai:gpt-4.1")).toBeUndefined();
    expect(recordsProfileFilter(summary.items, "p-alpha")).toBe("p-alpha");
    expect(recordsProfileFilter(summary.items, "p-missing")).toBeUndefined();
    // 汇总还没回来时沿用选中的 key，免得多打一次请求。
    expect(recordsProfileFilter(null, "p-alpha")).toBe("p-alpha");
    expect(recordsProfileFilter(null, "deleted:x:y")).toBeUndefined();
  });
});

describe("showDayTick", () => {
  it("标 1 号、每 5 天与月末", () => {
    const ticks = Array.from({ length: 31 }, (_, index) => index + 1).filter((day) => showDayTick(day, 31));
    expect(ticks).toEqual([1, 5, 10, 15, 20, 25, 30, 31]);
    expect(showDayTick(28, 28)).toBe(true);
  });
});
