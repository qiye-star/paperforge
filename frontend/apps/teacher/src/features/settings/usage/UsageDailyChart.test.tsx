// @vitest-environment happy-dom
/**
 * 图表组件只验"外壳"：空状态、图例、费用未定价提示、悬停明细。柱子的数值口径在
 * `usageSeries.test.ts` 里测；happy-dom 量不出尺寸，`ResponsiveContainer` 换成给定宽高的直出。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cloneElement, isValidElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type * as Recharts from "recharts";

import { profileSummary, usageSummary } from "./testFixtures";
import { UsageDailyChart, UsageTooltipContent } from "./UsageDailyChart";
import { ALL_PROFILES, buildChart, colorMap, type UsageMetric } from "./usageSeries";

// 测试专用调色板：占位字符串（不是真实颜色，生产代码走 useChartPalette()）；happy-dom 会拒绝把非法
// CSS 颜色值写进 `style.background`，所以「每个系列一个颜色」的唯一性断言直接查 `chart.series`，
// 不查 DOM 上的 `style.background`（与 usageSeries.test.ts 的取值方式一致）。
const TEST_COLORS = ["p0c", "p1c", "p2c", "p3c", "p4c", "p5c"];

vi.mock("recharts", async (importOriginal) => {
  const actual = await importOriginal<typeof Recharts>();
  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: ReactNode }) => (
      <div style={{ width: 800, height: 280 }}>
        {isValidElement<{ width?: number; height?: number }>(children)
          ? cloneElement(children, { width: 800, height: 280 })
          : children}
      </div>
    ),
  };
});

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const withUsage = usageSummary({
  items: [
    profileSummary({ profileKey: "p1", displayName: "主力模型", totalTokens: 1500, callCount: 3 }),
    profileSummary({ profileKey: "p2", displayName: "轻量模型", totalTokens: 200, callCount: 1 }),
    profileSummary({ profileKey: "deleted:openai:gpt-4.1", displayName: null, deleted: true, model: "gpt-4.1" }),
  ],
  daily: [
    {
      date: "2026-09-03",
      items: [
        { profileKey: "p1", tokens: 1500, costCny: 0.2, callCount: 3 },
        { profileKey: "p2", tokens: 200, costCny: null, callCount: 1 },
      ],
    },
  ],
});

async function render(summary = withUsage, metric: UsageMetric = "tokens", filter = ALL_PROFILES) {
  const chart = buildChart(summary, filter, metric, colorMap(summary.items, TEST_COLORS));
  await act(async () => {
    root.render(<UsageDailyChart chart={chart} metric={metric} month={summary.month} />);
  });
  return chart;
}

describe("UsageDailyChart", () => {
  it("没有任何调用时显示空状态", async () => {
    await render(usageSummary({ items: [profileSummary({ profileKey: "p1" })] }));
    expect(container.querySelector(".chart-empty")?.textContent).toContain("本月还没有调用记录");
  });

  it("有调用时不显示空状态，图例列出每个模型（已删除的带模型名）", async () => {
    const chart = await render();
    expect(container.querySelector(".chart-empty")).toBeNull();
    const legend = [...container.querySelectorAll(".usage-legend > span")].map((node) => node.textContent);
    expect(legend).toEqual(["主力模型", "轻量模型", "已删除的配置 · gpt-4.1"]);
    // 每个系列一个颜色：断言 chart.series 本身（不查 DOM 的 style.background，见上方注释）。
    expect(new Set(chart.series.map((entry) => entry.color)).size).toBe(3);
    expect(container.querySelectorAll(".usage-legend i")).toHaveLength(3);
  });

  it("筛选后图例只剩该模型", async () => {
    await render(withUsage, "tokens", "p2");
    const legend = [...container.querySelectorAll(".usage-legend > span")].map((node) => node.textContent);
    expect(legend).toEqual(["轻量模型"]);
  });

  it("费用模式下有未定价调用时给提示", async () => {
    await render(withUsage, "cost");
    expect(container.querySelector(".usage-legend-note")?.textContent).toContain("部分调用未定价");
  });

  it("只看未定价的模型、切到费用时说明都未定价，而不是说没有调用", async () => {
    await render(withUsage, "cost", "p2");
    const empty = container.querySelector(".chart-empty")?.textContent ?? "";
    expect(empty).toContain("本月的调用都未定价");
    expect(empty).not.toContain("还没有调用记录");
  });

  it("图表区有可读的 aria-label", async () => {
    await render();
    expect(container.querySelector(".usage-rechart")?.getAttribute("aria-label")).toBe(
      "2026年9月按日期与模型堆叠统计的Token图表",
    );
  });
});

describe("UsageTooltipContent", () => {
  it("列出当天各模型的值与合计", async () => {
    const chart = buildChart(withUsage, ALL_PROFILES, "tokens");
    await act(async () => {
      root.render(<UsageTooltipContent row={chart.rows[2]} series={chart.series} metric="tokens" />);
    });
    const text = container.textContent ?? "";
    expect(text).toContain("9月3日");
    expect(text).toContain("主力模型");
    expect(text).toContain("1,500 Token");
    expect(text).toContain("当日合计：1,700 Token");
    expect(text).not.toContain("已删除的配置");
  });

  it("费用模式下未定价的模型写「未定价」而不是 ¥0", async () => {
    const chart = buildChart(withUsage, ALL_PROFILES, "cost");
    await act(async () => {
      root.render(<UsageTooltipContent row={chart.rows[2]} series={chart.series} metric="cost" />);
    });
    const items = [...container.querySelectorAll("li")].map((node) => node.textContent);
    expect(items).toEqual(["主力模型¥0.2000", "轻量模型未定价"]);
  });

  it("没有调用的日子", async () => {
    const chart = buildChart(withUsage, ALL_PROFILES, "tokens");
    await act(async () => {
      root.render(<UsageTooltipContent row={chart.rows[0]} series={chart.series} metric="tokens" />);
    });
    expect(container.textContent).toContain("当天没有调用");
  });
});
