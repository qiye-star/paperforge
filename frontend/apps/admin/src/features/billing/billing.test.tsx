// @vitest-environment happy-dom
/**
 * 用量与账单页：运营 / 校管两个视图、「未定价」与「已删除模型」的渲染、图表提示。
 * 取数钩子整体换成可控的假体（照 guards.test.tsx 的做法）；组件用真 @jianti/ui。
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiClient from "@jianti/api-client";
import { createUiMount, type UiMounted } from "@jianti/ui/test-utils";

import { BillingTooltipContent } from "./BillingChart";
import BillingPage from "./BillingPage";
import { usageSummary } from "./testFixtures";

interface QueryState {
  data: unknown;
  isPending: boolean;
  isError: boolean;
  isFetching: boolean;
  isPlaceholderData: boolean;
  error: unknown;
  refetch: () => void;
}

function queryState(data: unknown): QueryState {
  return { data, isPending: false, isError: false, isFetching: false, isPlaceholderData: false, error: null, refetch: () => {} };
}

const api = vi.hoisted(() => ({
  session: null as null | { user: { pool: string } },
  listeners: new Set<(state: unknown) => void>(),
  platformUsage: vi.fn(),
  usageSummary: vi.fn(),
  usageRecords: vi.fn(),
}));

vi.mock("@jianti/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiClient>();
  return {
    ...actual,
    getSession: () => api.session,
    subscribeSession: (listener: (state: unknown) => void) => {
      api.listeners.add(listener);
      return () => api.listeners.delete(listener);
    },
    usePlatformUsage: (...args: unknown[]) => api.platformUsage(...args),
    useUsageSummary: (...args: unknown[]) => api.usageSummary(...args),
    useUsageRecords: (...args: unknown[]) => api.usageRecords(...args),
  };
});

function setPool(pool: string) {
  api.session = { user: { pool } };
  for (const listener of api.listeners) listener(api.session);
}

function schoolTotals(costCny: number | null) {
  return {
    inputTokens: 1000,
    outputTokens: 500,
    cachedInputTokens: 0,
    cachedOutputTokens: 0,
    totalTokens: 1500,
    callCount: 7,
    costCny,
    processedPages: 12,
    pricedPages: 0,
    averageCostPerPage: null,
    todayTokens: 0,
    todayCostCny: null,
  };
}

describe("BillingPage", () => {
  let mounted: UiMounted;
  const render = async () => {
    await mounted.render(
      <QueryClientProvider client={new QueryClient()}>
        <BillingPage />
      </QueryClientProvider>,
    );
  };

  beforeEach(() => {
    mounted = createUiMount();
    api.listeners.clear();
    api.platformUsage.mockReset().mockReturnValue(queryState(usageSummary()));
    api.usageSummary.mockReset().mockReturnValue(
      queryState({
        month: "2026-09",
        today: null,
        daily: [],
        totals: schoolTotals(null),
        items: [
          {
            profileKey: "deleted:openai:gpt-x",
            displayName: null,
            deleted: true,
            provider: "openai",
            model: "gpt-x",
            inputTokens: 1000,
            outputTokens: 500,
            cachedInputTokens: 0,
            cachedOutputTokens: 0,
            totalTokens: 1500,
            callCount: 7,
            costCny: null,
            processedPages: 12,
            pricedPages: 0,
            pageCostCny: 0,
            averageCostPerPage: null,
            todayTokens: 0,
            todayCostCny: null,
          },
        ],
      }),
    );
    api.usageRecords.mockReset().mockReturnValue(
      queryState({ items: [], pagination: { page: 1, pageSize: 20, total: 0, pageCount: 0 } }),
    );
  });
  afterEach(async () => {
    await mounted.unmount();
    document.body.innerHTML = "";
  });

  it("运营：未定价的费用显示「未定价」而不是 0，已定价的正常显示金额", async () => {
    setPool("ops");
    await render();
    const table = document.querySelector<HTMLTableElement>('table[aria-label$="各租户模型用量"]')!;
    const rows = [...table.querySelectorAll("tbody tr")];
    const costOf = (row: Element) => row.querySelector("td:last-child")?.textContent ?? "";

    // 第一所学校：已定价的模型 12.50，已删除模型行 null。
    expect(costOf(rows[0]!)).toContain("¥12.50");
    expect(costOf(rows[1]!)).toBe("未定价");
    // 第二所学校整体未定价：模型行、小计行都是「未定价」，不出现 ¥0。
    const b = rows.filter((row) => row.textContent?.includes("实验小学") || row.textContent?.includes("小计"));
    expect(b.some((row) => costOf(row) === "未定价")).toBe(true);
    expect(table.textContent).not.toContain("¥0.00");
    expect(table.textContent).not.toMatch(/¥0(?!\.\d*[1-9])/);
    // 有已定价部分但还有未定价调用：金额下注明。
    expect(costOf(rows[2]!)).toContain("另有 3 次调用未定价");
  });

  it("运营：已删除的配置桶标「已删除模型」并附 provider:model；小计与合计行存在", async () => {
    setPool("ops");
    await render();
    const text = document.querySelector('table[aria-label$="各租户模型用量"]')!.textContent ?? "";
    expect(text).toContain("已删除模型");
    expect(text).toContain("openai:gpt-x");
    expect(text).toContain("小计 · 平台模型");
    expect(text).toContain("合计 · 平台模型");
    expect(text).toContain("识题主力");
    expect(text).toContain("zhipu:glm-4v");
  });

  it("运营：顶部估算费用指标 12.50，且注明有 5 次调用未定价；用千分位数字", async () => {
    setPool("ops");
    await render();
    const cost = document.querySelector('[data-metric="cost"]')!;
    expect(cost.textContent).toContain("¥12.50");
    expect(cost.textContent).toContain("另有 5 次调用未定价");
  });

  it("运营：整体没有已定价调用时，指标卡也是「未定价」", async () => {
    setPool("ops");
    const summary = usageSummary();
    summary.totals = summary.totals.map((entry) => ({ ...entry, costCny: null }));
    api.platformUsage.mockReturnValue(queryState(summary));
    await render();
    expect(document.querySelector('[data-metric="cost"] strong')?.textContent).toBe("未定价");
  });

  it("按使用者切换：运营取 /platform/usage，校管取本校 /usage，互不调用对方的钩子", async () => {
    setPool("ops");
    await render();
    expect(document.querySelector("[data-billing-audience]")?.getAttribute("data-billing-audience")).toBe("ops");
    expect(api.platformUsage).toHaveBeenCalled();
    expect(api.usageSummary).not.toHaveBeenCalled();

    api.platformUsage.mockClear();
    await act(async () => setPool("biz"));
    expect(document.querySelector("[data-billing-audience]")?.getAttribute("data-billing-audience")).toBe("school");
    expect(api.usageSummary).toHaveBeenCalled();
    expect(api.platformUsage).not.toHaveBeenCalled();
  });

  it("校管：指标与模型表复用同一套格式：未定价、已删除模型 + provider:model", async () => {
    setPool("biz");
    await render();
    expect(document.querySelector('[data-metric="cost"] strong')?.textContent).toBe("未定价");
    const table = document.querySelector<HTMLTableElement>('table[aria-label$="本校模型用量"]')!;
    expect(table.textContent).toContain("已删除模型");
    expect(table.textContent).toContain("openai:gpt-x");
    expect(table.querySelector("tbody tr td:last-child")?.textContent).toBe("未定价");
    // 校管视图没有运营的租户 × 模型表。
    expect(document.querySelector('table[aria-label$="各租户模型用量"]')).toBeNull();
  });

  it("运营：读取失败给重试；无权限（not_found）不给重试", async () => {
    setPool("ops");
    const { ApiError } = await import("@jianti/api-client");
    api.platformUsage.mockReturnValue({
      ...queryState(undefined),
      isError: true,
      error: new ApiError("not_found", 404, "找不到", {}),
    });
    await render();
    expect(document.querySelector(".admin-query-error")?.textContent).toContain("没有查看平台用量的权限");
    expect(document.querySelector(".admin-query-error button")).toBeNull();
  });
});

describe("BillingTooltipContent", () => {
  let mounted: UiMounted;
  beforeEach(() => {
    mounted = createUiMount({ providers: false });
  });
  afterEach(async () => {
    await mounted.unmount();
  });

  it("未定价的租户提示「未定价」，不写 ¥0", async () => {
    await mounted.render(
      <BillingTooltipContent
        bar={{ tenantId: "b", tenantName: "实验小学", costCny: null, partiallyUnpriced: false, unpricedRecordCount: 2 }}
      />,
    );
    expect(mounted.container.textContent).toContain("未定价");
    expect(mounted.container.textContent).not.toContain("¥");
  });

  it("部分未定价：金额之外说明实际更高", async () => {
    await mounted.render(
      <BillingTooltipContent
        bar={{ tenantId: "a", tenantName: "第一中学", costCny: 12.5, partiallyUnpriced: true, unpricedRecordCount: 3 }}
      />,
    );
    expect(mounted.container.textContent).toContain("¥12.50");
    expect(mounted.container.textContent).toContain("另有 3 次调用未定价");
  });
});
