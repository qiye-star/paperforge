// @vitest-environment happy-dom
/**
 * 整页挂载 `ModelUsagePage`，三个用量查询与角色都换成桩：断言月份步进器的上限按北京时间、
 * 角色决定副标题与明细的「教师」列、非本月时「今日」为「—」、模型筛选联动指标/卡片/明细。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cloneElement, isValidElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type * as Recharts from "recharts";

import { pickOption } from "@jianti/ui/test-utils";
import {
  ApiError,
  useActiveTenantRole,
  useQuotaStatus,
  useUsageRecords,
  useUsageSummary,
  type UsageSummary,
} from "@jianti/api-client";

import { ModelUsagePage, USAGE_FOOTNOTE } from "./ModelUsagePage";
import { profileSummary, quotaPeriod, usageRecord, usageSummary } from "./testFixtures";

vi.mock("@jianti/api-client", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("@jianti/api-client");
  return {
    ...actual,
    useUsageSummary: vi.fn(),
    useUsageRecords: vi.fn(),
    useQuotaStatus: vi.fn(),
    useActiveTenantRole: vi.fn(),
  };
});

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

const mocked = {
  summary: vi.mocked(useUsageSummary),
  records: vi.mocked(useUsageRecords),
  quota: vi.mocked(useQuotaStatus),
  role: vi.mocked(useActiveTenantRole),
};

function result<T>(data: T | undefined, over: Record<string, unknown> = {}) {
  return {
    data,
    isPending: data === undefined,
    isError: false,
    error: null,
    isFetching: false,
    isPlaceholderData: false,
    refetch: vi.fn(),
    ...over,
  };
}

const alpha = profileSummary({
  profileKey: "p-alpha",
  displayName: "主力模型",
  totalTokens: 1_500_000,
  inputTokens: 1_200_000,
  outputTokens: 300_000,
  callCount: 30,
  costCny: 3.2,
  processedPages: 80,
  pricedPages: 80,
  pageCostCny: 3.2,
  averageCostPerPage: 0.04,
  todayTokens: 12_000,
  todayCostCny: 0.05,
});
const beta = profileSummary({
  profileKey: "p-beta",
  displayName: "轻量模型",
  model: "qwen-vl",
  totalTokens: 20_000,
  callCount: 5,
  processedPages: 4,
});

const september = usageSummary({
  month: "2026-09",
  today: "2026-09-26",
  items: [alpha, beta],
  totals: {
    inputTokens: 1_200_000,
    outputTokens: 300_000,
    cachedInputTokens: 0,
    cachedOutputTokens: 0,
    totalTokens: 1_520_000,
    callCount: 35,
    costCny: 3.2,
    processedPages: 84,
    pricedPages: 80,
    averageCostPerPage: 0.04,
    todayTokens: 12_000,
    todayCostCny: 0.05,
  },
  daily: [{ date: "2026-09-26", items: [{ profileKey: "p-alpha", tokens: 12_000, costCny: 0.05, callCount: 1 }] }],
});

const august = usageSummary({ month: "2026-08", today: null, items: [alpha] });

const summaries: Record<string, UsageSummary> = { "2026-09": september, "2026-08": august };

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers({ toFake: ["Date"] });
  // 北京时间 2026-09-26 12:00。
  vi.setSystemTime(new Date("2026-09-26T04:00:00Z"));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);

  mocked.role.mockReturnValue("teacher");
  mocked.summary.mockImplementation(
    (month: string) =>
      result(summaries[month] ?? usageSummary({ month, today: null })) as unknown as ReturnType<typeof useUsageSummary>,
  );
  mocked.quota.mockReturnValue(result({ quotas: [] }) as unknown as ReturnType<typeof useQuotaStatus>);
  mocked.records.mockReturnValue(
    result({
      items: [usageRecord({ id: "r1", userDisplayName: "王老师" })],
      pagination: { page: 1, pageSize: 20, pageCount: 1, total: 1 },
    }) as unknown as ReturnType<typeof useUsageRecords>,
  );
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.clearAllMocks();
});

async function render() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <ModelUsagePage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
}

function button(label: string): HTMLButtonElement {
  const found = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (!found) throw new Error(`找不到按钮 ${label}`);
  return found;
}

function metric(label: string): { value: string; detail: string } {
  const card = [...container.querySelectorAll(".usage-metric")].find(
    (node) => node.querySelector("span")?.textContent === label,
  );
  if (!card) throw new Error(`找不到指标卡 ${label}`);
  return {
    value: card.querySelector("strong")?.textContent ?? "",
    detail: card.querySelector("small")?.textContent ?? "",
  };
}

async function selectModel(label: string) {
  await pickOption("筛选模型", label, container);
}

describe("月份步进器", () => {
  it("默认北京时间本月，且不能翻到下个月", async () => {
    await render();
    expect(mocked.summary).toHaveBeenLastCalledWith("2026-09");
    expect(container.querySelector(".month-stepper strong")?.textContent).toBe("2026年9月");
    expect(button("下个月").disabled).toBe(true);
    expect(button("上个月").disabled).toBe(false);
  });

  it("UTC 还是 9 月底、北京已是 10 月 1 日时，默认月份是 10 月", async () => {
    vi.setSystemTime(new Date("2026-09-30T17:00:00Z"));
    await render();
    expect(mocked.summary).toHaveBeenLastCalledWith("2026-10");
  });

  it("翻到上个月后可以再翻回来；非本月时「今日 Token」为「—」", async () => {
    await render();
    expect(metric("今日 Token").value).toBe("12,000");

    await act(async () => button("上个月").click());
    expect(mocked.summary).toHaveBeenLastCalledWith("2026-08");
    expect(container.querySelector(".month-stepper strong")?.textContent).toBe("2026年8月");
    expect(button("下个月").disabled).toBe(false);
    expect(metric("今日 Token")).toEqual({ value: "—", detail: "非本月" });
    expect(mocked.records.mock.calls.at(-1)?.[0]).toMatchObject({ month: "2026-08", page: 1 });

    await act(async () => button("下个月").click());
    expect(mocked.summary).toHaveBeenLastCalledWith("2026-09");
    expect(button("下个月").disabled).toBe(true);
  });
});

describe("按角色", () => {
  it("页头用共用 PageHeader：图标块 + 标题，操作按钮在右侧，没有「设置 /」面包屑", async () => {
    await render();
    const header = container.querySelector(".ui-page-header")!;
    expect(header.querySelector("h1")?.textContent).toBe("用量与费用");
    expect(header.querySelector(".ui-page-tile svg")).not.toBeNull();
    expect(header.querySelector(".ui-page-actions")?.textContent).toContain("刷新用量");
    expect(container.querySelector(".eyebrow")).toBeNull();
  });

  it("教师：副标题说只统计本人，明细没有教师列", async () => {
    await render();
    const subtitle = container.querySelector(".ui-page-summary")?.textContent ?? "";
    expect(subtitle).toContain("仅统计你本人的调用");
    expect(subtitle).not.toContain("全校");
    expect([...container.querySelectorAll("thead th")].map((node) => node.textContent)).not.toContain("教师");
  });

  it("学校管理员：副标题说统计全校，明细带教师列", async () => {
    mocked.role.mockReturnValue("school_admin");
    await render();
    expect(container.querySelector(".ui-page-summary")?.textContent).toContain("统计全校教师的调用");
    expect([...container.querySelectorAll("thead th")].map((node) => node.textContent)).toContain("教师");
    expect(container.querySelector("tbody")?.textContent).toContain("王老师");
  });
});

describe("指标与筛选", () => {
  it("全部模型时用服务端 totals", async () => {
    await render();
    expect(metric("本月 Token").value).toBe("152 万");
    expect(metric("本月估算费用").value).toBe("¥3.20");
    expect(metric("本月处理页数").value).toBe("84");
    expect(metric("本月处理页数").detail).toBe("按模型去重页面，重试不重复计页");
    expect(metric("平均每页成本").value).toBe("¥0.0400");
    expect(container.querySelectorAll(".usage-model-card")).toHaveLength(2);
  });

  it("筛到某个模型后指标、卡片、明细一起变", async () => {
    await render();
    await selectModel("轻量模型");
    expect(metric("本月 Token").value).toBe("20,000");
    expect(metric("本月估算费用").value).toBe("未定价");
    expect(metric("平均每页成本").value).toBe("未定价");
    const cards = [...container.querySelectorAll(".usage-model-card")];
    expect(cards.map((node) => node.getAttribute("data-profile-key"))).toEqual(["p-beta"]);
    expect(mocked.records.mock.calls.at(-1)?.[0]).toMatchObject({ modelProfileId: "p-beta" });
  });

  it("管理模型配置的入口与脚注", async () => {
    await render();
    const link = [...container.querySelectorAll("a")].find((node) => node.textContent?.includes("管理模型配置"));
    expect(link?.getAttribute("href")).toBe("/settings/models");
    expect(container.querySelector(".usage-footnote")?.textContent).toBe(USAGE_FOOTNOTE);
    expect(USAGE_FOOTNOTE).toContain("修改单价只影响之后的调用");
  });
});

describe("配额", () => {
  it("没有配额时不显示配额区", async () => {
    await render();
    expect(container.querySelector(".usage-quota-panel")).toBeNull();
  });

  it("有阻断性超限时显示横幅", async () => {
    mocked.quota.mockReturnValue(
      result({
        quotas: [quotaPeriod({ breaches: [{ limitName: "max_pages", used: 120, limit: 100, blocking: true }] })],
      }) as unknown as ReturnType<typeof useQuotaStatus>,
    );
    await render();
    expect(container.querySelector(".quota-banner.blocking")?.textContent).toContain("本校平台模型额度已用尽");
  });
});

describe("加载与错误", () => {
  it("加载中", async () => {
    mocked.summary.mockReturnValue(result(undefined) as unknown as ReturnType<typeof useUsageSummary>);
    await render();
    expect(container.querySelector(".usage-loading")?.textContent).toContain("正在读取用量");
  });

  it("一般错误给重试按钮", async () => {
    const refetch = vi.fn();
    mocked.summary.mockReturnValue(
      result(undefined, {
        isPending: false,
        isError: true,
        error: new ApiError("internal_error", 500, "服务暂时不可用", {}),
        refetch,
      }) as unknown as ReturnType<typeof useUsageSummary>,
    );
    await render();
    const error = container.querySelector(".usage-panel .form-error");
    expect(error?.textContent).toContain("用量读取失败：服务暂时不可用");
    const retry = [...(error?.querySelectorAll("button") ?? [])].find((node) => node.textContent === "重试");
    await act(async () => retry?.click());
    expect(refetch).toHaveBeenCalled();
  });

  it("forbidden 按错误码给权限提示，不给重试", async () => {
    mocked.summary.mockReturnValue(
      result(undefined, {
        isPending: false,
        isError: true,
        error: new ApiError("forbidden", 403, "无权访问", {}),
      }) as unknown as ReturnType<typeof useUsageSummary>,
    );
    await render();
    const error = container.querySelector(".usage-panel .form-error");
    expect(error?.textContent).toContain("没有查看模型用量的权限");
    expect(error?.querySelector("button")).toBeNull();
  });
});
