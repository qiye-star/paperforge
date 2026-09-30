import { describe, expect, it } from "vitest";

import { buildBillingRows, DELETED_MODEL_LABEL, modelLabel, sumCost, tenantCostBars } from "./billingRows";
import { compactNumber, exactNumber, money, shiftMonth, UNPRICED_TEXT } from "./format";
import { subtotal, usageRow, usageSummary } from "./testFixtures";

describe("未定价规则", () => {
  it("money(null) 是「未定价」，绝不是 0 或 -", () => {
    expect(money(null)).toBe(UNPRICED_TEXT);
    expect(money(null)).toBe("未定价");
    expect(money(null)).not.toMatch(/0|-|—/);
    expect(money(0)).toBe("¥0.00");
  });

  it("sumCost：全 null 才是 null，只要有一个已定价就求已定价部分之和", () => {
    expect(sumCost([null, null])).toBeNull();
    expect(sumCost([])).toBeNull();
    expect(sumCost([null, 2.5, 1])).toBe(3.5);
    expect(sumCost([0, null])).toBe(0);
  });

  it("金额：不足 1 元保留 4 位小数；整数千分位固定英文逗号", () => {
    expect(money(0.4567)).toBe("¥0.4567");
    expect(money(1234.5)).toBe("¥1,234.50");
    expect(exactNumber(31200000)).toBe("31,200,000");
    expect(compactNumber(1234567)).toBe("123.5 万");
    expect(shiftMonth("2026-01", -1)).toBe("2025-12");
  });
});

describe("modelLabel", () => {
  it("已删除的配置桶叫「已删除模型」并附 provider:model", () => {
    expect(modelLabel(usageRow({ deleted: true, displayName: null, provider: "openai", model: "gpt-x" }))).toEqual({
      name: DELETED_MODEL_LABEL,
      sub: "openai:gpt-x",
    });
    expect(DELETED_MODEL_LABEL).toBe("已删除模型");
  });

  it("正常配置用显示名，副标题是 provider:model", () => {
    expect(modelLabel(usageRow())).toEqual({ name: "识题主力", sub: "zhipu:glm-4v" });
  });
});

describe("buildBillingRows", () => {
  const rows = buildBillingRows(usageSummary());

  it("按租户分组：模型行 → 该租户小计；末尾是全平台合计", () => {
    expect(rows.map((row) => `${row.kind}:${row.tenantName ?? "-"}`)).toEqual([
      "model:第一中学",
      "model:第一中学",
      "subtotal:第一中学",
      "model:实验小学",
      "subtotal:实验小学",
      "total:-",
    ]);
  });

  it("只有租户的第一行显示租户名", () => {
    expect(rows.filter((row) => row.showTenant).map((row) => row.tenantName)).toEqual(["第一中学", "实验小学"]);
  });

  it("小计与合计沿用服务端的 null，不被改写成 0", () => {
    const bSubtotal = rows.find((row) => row.kind === "subtotal" && row.tenantName === "实验小学");
    expect(bSubtotal?.costCny).toBeNull();
    expect(rows.find((row) => row.kind === "total")?.costCny).toBe(12.5);
    expect(rows.find((row) => row.kind === "total")?.name).toBe("合计 · 平台模型");
  });
});

describe("tenantCostBars", () => {
  it("整体未定价的租户 cost 为 null 且排最后；部分未定价标记 partiallyUnpriced", () => {
    const bars = tenantCostBars(usageSummary());
    expect(bars.map((bar) => [bar.tenantName, bar.costCny, bar.partiallyUnpriced])).toEqual([
      ["第一中学", 12.5, true],
      ["实验小学", null, false],
    ]);
  });

  it("跨 scope 相加；一个 scope 未定价、另一个已定价时只求已定价之和", () => {
    const summary = usageSummary();
    summary.subtotals = [
      subtotal({ scope: "platform", costCny: null, unpricedRecordCount: 1 }),
      subtotal({ scope: "tenant", costCny: 2, unpricedRecordCount: 0 }),
    ];
    const [bar] = tenantCostBars(summary);
    expect(bar?.costCny).toBe(2);
    expect(bar?.partiallyUnpriced).toBe(true);
  });
});
