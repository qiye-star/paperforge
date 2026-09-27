// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { useUsageRecords, type UsageRecordPage, type UsageRecordsQuery } from "@jianti/api-client";

import { usageRecord } from "./testFixtures";
import { RECORDS_PAGE_SIZE, UsageRecordsTable } from "./UsageRecordsTable";

vi.mock("@jianti/api-client", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("@jianti/api-client");
  return { ...actual, useUsageRecords: vi.fn() };
});

const mockedUseUsageRecords = vi.mocked(useUsageRecords);

function queryResult(data: UsageRecordPage | undefined, over: Record<string, unknown> = {}) {
  return {
    data,
    isPending: data === undefined,
    isError: false,
    error: null,
    isFetching: false,
    isPlaceholderData: false,
    refetch: vi.fn(),
    ...over,
  } as unknown as ReturnType<typeof useUsageRecords>;
}

const page1: UsageRecordPage = {
  items: [
    usageRecord({ id: "r1", purpose: "page_extraction", costCny: 0.06, cachedInputTokens: 500 }),
    usageRecord({ id: "r2", purpose: "variation_generation", pageCount: 0, costCny: null }),
    usageRecord({ id: "r3", purpose: "variation_review", profileDisplayName: null, model: "gpt-4.1" }),
    usageRecord({ id: "r4", purpose: "submission_grading", userDisplayName: "李老师" }),
    usageRecord({ id: "r5", purpose: "connection_test" }),
  ],
  pagination: { page: 1, pageSize: RECORDS_PAGE_SIZE, pageCount: 3, total: 45 },
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  mockedUseUsageRecords.mockImplementation(() => queryResult(page1));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

async function render(props: Partial<Parameters<typeof UsageRecordsTable>[0]> = {}) {
  await act(async () => {
    root.render(<UsageRecordsTable month="2026-09" showTeacher={false} {...props} />);
  });
}

function lastQuery(): UsageRecordsQuery {
  return mockedUseUsageRecords.mock.calls.at(-1)?.[0] as UsageRecordsQuery;
}

function headers(): string[] {
  return [...container.querySelectorAll("thead th")].map((node) => node.textContent ?? "");
}

function button(label: string): HTMLButtonElement {
  const found = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (!found) throw new Error(`找不到按钮 ${label}`);
  return found;
}

describe("UsageRecordsTable", () => {
  it("按月份、每页 20 条请求，并带上配置筛选", async () => {
    await render({ modelProfileId: "p1" });
    expect(lastQuery()).toEqual({
      page: 1,
      pageSize: 20,
      month: "2026-09",
      purpose: undefined,
      modelProfileId: "p1",
    });
  });

  it("用途显示中文，已删除的配置、未定价、无页数各有文案", async () => {
    await render();
    const rows = [...container.querySelectorAll("tbody tr")];
    const purposes = rows.map((row) => row.children[1]?.textContent);
    expect(purposes).toEqual(["识题", "变式生成", "变式审校", "批改", "连接测试"]);
    expect(rows[0]?.textContent).toContain("¥0.0600");
    expect(rows[0]?.textContent).toContain("缓存 500");
    expect(rows[1]?.textContent).toContain("未定价");
    expect(rows[1]?.children[3]?.textContent).toBe("—");
    expect(rows[2]?.children[2]?.textContent).toContain("已删除的配置");
    expect(rows[2]?.children[2]?.textContent).toContain("gpt-4.1");
    expect(container.textContent).toContain("共 45 次调用");
  });

  it("教师看不到「教师」列", async () => {
    await render({ showTeacher: false });
    expect(headers()).not.toContain("教师");
    expect(container.textContent).not.toContain("王老师");
  });

  it("学校管理员多一列「教师」", async () => {
    await render({ showTeacher: true });
    expect(headers()[1]).toBe("教师");
    const teachers = [...container.querySelectorAll("tbody tr")].map((row) => row.children[1]?.textContent);
    expect(teachers).toContain("李老师");
    expect(teachers).toContain("王老师");
  });

  it("翻页：第一页禁用上一页，下一页请求第 2 页", async () => {
    await render();
    expect(button("上一页").disabled).toBe(true);
    expect(button("下一页").disabled).toBe(false);
    expect(container.querySelector(".bank-pagination")?.textContent).toContain("第 1 / 3 页");

    await act(async () => button("下一页").click());
    expect(lastQuery().page).toBe(2);
    expect(button("上一页").disabled).toBe(false);
  });

  it("最后一页禁用下一页", async () => {
    mockedUseUsageRecords.mockImplementation(() =>
      queryResult({ ...page1, pagination: { page: 1, pageSize: 20, pageCount: 1, total: 5 } }),
    );
    await render();
    expect(button("下一页").disabled).toBe(true);
  });

  it("按用途筛选时回到第 1 页", async () => {
    await render();
    await act(async () => button("下一页").click());
    expect(lastQuery().page).toBe(2);

    const select = container.querySelector<HTMLSelectElement>('select[aria-label="筛选用途"]');
    if (!select) throw new Error("缺少用途筛选");
    await act(async () => {
      select.value = "variation_generation";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(lastQuery()).toMatchObject({ page: 1, purpose: "variation_generation" });
  });

  it("已删除的配置无法筛选时给出说明", async () => {
    await render({ unfilterableProfile: true });
    expect(container.textContent).toContain("已删除的配置无法单独筛选");
  });

  it("没有记录时显示空状态", async () => {
    mockedUseUsageRecords.mockImplementation(() =>
      queryResult({ items: [], pagination: { page: 1, pageSize: 20, pageCount: 0, total: 0 } }),
    );
    await render();
    expect(container.querySelector(".usage-empty")?.textContent).toContain("没有符合条件的调用记录");
    expect(container.querySelector(".bank-pagination")).toBeNull();
  });

  it("读取失败时可重试", async () => {
    const refetch = vi.fn();
    mockedUseUsageRecords.mockImplementation(() =>
      queryResult(undefined, { isPending: false, isError: true, error: new Error("offline"), refetch }),
    );
    await render();
    const retry = [...container.querySelectorAll("button")].find((node) => node.textContent === "重试");
    await act(async () => retry?.click());
    expect(refetch).toHaveBeenCalled();
  });
});
