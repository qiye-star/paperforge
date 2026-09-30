// @vitest-environment happy-dom
/**
 * 配额页：运营表格（不限 / 琥珀 / 红圈只给正在阻断的）、编辑面板校验与服务端错误映射、删除确认、使用者切换。
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiClient from "@jianti/api-client";
import { cancelIn, clickEl, confirmIn, createUiMount, dialogByTitle, flushMotion, typeValue, type UiMounted } from "@jianti/ui/test-utils";

import QuotasPage from "./QuotasPage";
import { platformQuota } from "./testFixtures";

const api = vi.hoisted(() => ({
  session: null as null | { user: { pool: string } },
  listeners: new Set<(state: unknown) => void>(),
  quotas: vi.fn(),
  quotaStatus: vi.fn(),
  upsert: vi.fn(),
  remove: vi.fn(),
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
    usePlatformQuotas: (...args: unknown[]) => api.quotas(...args),
    useQuotaStatus: (...args: unknown[]) => api.quotaStatus(...args),
    useUpsertTenantQuota: () => ({ mutate: api.upsert, isPending: false }),
    useDeleteTenantQuota: () => ({ mutate: api.remove, isPending: false }),
    usePlatformTenantOptions: () => ({ data: [], isPending: false }),
  };
});

function setPool(pool: string) {
  api.session = { user: { pool } };
  for (const listener of api.listeners) listener(api.session);
}

function quotaPage(items: unknown[]) {
  return {
    data: { items, pagination: { page: 1, pageSize: 30, total: items.length, pageCount: 1 } },
    isPending: false,
    isError: false,
    isPlaceholderData: false,
    error: null,
    refetch: () => {},
  };
}

const BLOCKING = platformQuota({
  breaches: [{ limitName: "max_pages", used: 5100, limit: 5000, blocking: true }],
  breaching: true,
  used: { pages: 5100, inputTokens: 31_200_000, outputTokens: 0, variations: 88 },
});
const NEAR = platformQuota({
  tenantId: "tenant-b",
  tenantName: "实验小学",
  period: "day",
  onExceed: "warn",
  limits: { maxPages: 100, maxInputTokens: null, maxOutputTokens: null, maxVariations: null },
  used: { pages: 90, inputTokens: 0, outputTokens: 0, variations: 0 },
});
const FINE = platformQuota({
  tenantId: "tenant-c",
  tenantName: "育才中学",
  limits: { maxPages: 1000, maxInputTokens: null, maxOutputTokens: null, maxVariations: null },
  used: { pages: 10, inputTokens: 0, outputTokens: 0, variations: 0 },
});

describe("QuotasPage", () => {
  let mounted: UiMounted;
  const render = async () => {
    await mounted.render(
      <QueryClientProvider client={new QueryClient()}>
        <QuotasPage />
      </QueryClientProvider>,
    );
  };
  const rowOf = (name: string) =>
    [...document.querySelectorAll("tbody tr")].find((row) => row.textContent?.includes(name)) as HTMLElement;

  beforeEach(() => {
    mounted = createUiMount();
    api.listeners.clear();
    api.quotas.mockReset().mockReturnValue(quotaPage([BLOCKING, NEAR, FINE]));
    api.quotaStatus.mockReset();
    api.upsert.mockReset();
    api.remove.mockReset();
  });
  afterEach(async () => {
    await mounted.unmount();
    document.body.innerHTML = "";
  });

  it("运营：上限 null 显示「不限」，数字带千分位，并说明阻断会给用户看到 quota_exceeded", async () => {
    setPool("ops");
    await render();
    const first = rowOf("第一中学");
    expect(first.textContent).toContain("5,100");
    expect(first.textContent).toContain("5,000 页");
    expect(first.textContent).toContain("31,200,000");
    expect(first.textContent).toContain("不限");
    expect(document.querySelector("[data-quota-explain]")?.textContent).toContain("quota_exceeded");
    expect(document.querySelector("[data-quota-explain]")?.textContent).toContain("联系");
  });

  it("运营：红圈只给正在阻断的租户；接近上限只是琥珀提示；超额行为用 阻断 / 仅告警 徽标", async () => {
    setPool("ops");
    await render();
    expect(rowOf("第一中学").querySelector("[data-quota-blocking]")?.textContent).toContain("需要运营处理");
    expect(rowOf("第一中学").textContent).toContain("阻断");
    expect(rowOf("实验小学").querySelector("[data-quota-blocking]")).toBeNull();
    expect(rowOf("实验小学").querySelector("[data-quota-notice]")?.textContent).toBe("接近上限");
    expect(rowOf("实验小学").textContent).toContain("仅告警");
    expect(rowOf("育才中学").querySelector("[data-quota-blocking],[data-quota-notice]")).toBeNull();
    expect(document.querySelectorAll("[data-quota-blocking]").length).toBe(1);
    // 进度条：接近上限的琥珀，阻断的另用需要处理色。
    expect(rowOf("实验小学").querySelector(".quota-meter.is-notice")).not.toBeNull();
    expect(rowOf("第一中学").querySelector(".quota-meter.is-blocking")).not.toBeNull();
  });

  it("编辑面板：客户端校验负数 / 小数，不发请求", async () => {
    setPool("ops");
    await render();
    await clickEl(document.querySelector('[aria-label="编辑第一中学的每月配额"]'));
    await flushMotion();
    const sheet = dialogByTitle("编辑配额");
    await typeValue(sheet.querySelector("#quota-limit-maxPages"), "-5");
    await typeValue(sheet.querySelector("#quota-limit-maxVariations"), "1.5");
    await clickEl([...sheet.querySelectorAll("button")].find((button) => button.textContent === "保存"));
    expect(sheet.querySelectorAll(".field-error").length).toBe(2);
    expect(sheet.textContent).toContain("请输入不小于 0 的整数");
    expect(sheet.querySelector("#quota-limit-maxPages")?.getAttribute("aria-invalid")).toBe("true");
    expect(api.upsert).not.toHaveBeenCalled();
  });

  it("编辑面板：合法输入发出 PUT 参数（留空 = null，onExceed 原样）", async () => {
    setPool("ops");
    await render();
    await clickEl(document.querySelector('[aria-label="编辑第一中学的每月配额"]'));
    await flushMotion();
    const sheet = dialogByTitle("编辑配额");
    await typeValue(sheet.querySelector("#quota-limit-maxPages"), "6,000");
    await typeValue(sheet.querySelector("#quota-limit-maxInputTokens"), "");
    await clickEl([...sheet.querySelectorAll("button")].find((button) => button.textContent === "保存"));
    expect(api.upsert).toHaveBeenCalledTimes(1);
    expect(api.upsert.mock.calls[0]?.[0]).toEqual({
      tenantId: "tenant-a",
      period: "month",
      body: { maxPages: 6000, maxInputTokens: null, maxOutputTokens: null, maxVariations: null, onExceed: "block" },
    });
  });

  it("编辑面板：服务端 validation_failed 映射为固定说明，按 code 而非 detail", async () => {
    setPool("ops");
    const { ApiError } = await import("@jianti/api-client");
    api.upsert.mockImplementation((_input: unknown, options: { onError: (error: unknown) => void }) => {
      options.onError(new ApiError("validation_failed", 422, "pydantic 原始文案 ge=0", {}));
    });
    await render();
    await clickEl(document.querySelector('[aria-label="编辑第一中学的每月配额"]'));
    await flushMotion();
    const sheet = dialogByTitle("编辑配额");
    await clickEl([...sheet.querySelectorAll("button")].find((button) => button.textContent === "保存"));
    const message = sheet.querySelector("[data-quota-server-error]")?.textContent ?? "";
    expect(message).toContain("不小于 0 的整数");
    expect(message).not.toContain("pydantic");
  });

  it("删除：先弹确认，取消不发请求；确认后才 DELETE 对应租户与周期", async () => {
    setPool("ops");
    await render();
    const deleteButton = () => document.querySelector('[aria-label="删除实验小学的每日配额"]');
    await clickEl(deleteButton());
    await flushMotion();
    expect(dialogByTitle("删除配额").textContent).toContain("实验小学");
    await cancelIn("删除配额");
    expect(api.remove).not.toHaveBeenCalled();

    await clickEl(deleteButton());
    await flushMotion();
    await confirmIn("删除配额");
    expect(api.remove).toHaveBeenCalledTimes(1);
    expect(api.remove.mock.calls[0]?.[0]).toEqual({ tenantId: "tenant-b", period: "day" });
  });

  it("按使用者切换：校管是只读视图（无新增/编辑/删除），且不调用运营的 /platform/quotas", async () => {
    setPool("ops");
    await render();
    expect(document.querySelector("[data-quotas-audience]")?.getAttribute("data-quotas-audience")).toBe("ops");
    expect(document.body.textContent).toContain("新增配额");

    api.quotas.mockClear();
    api.quotaStatus.mockReturnValue({
      data: {
        quotas: [
          {
            period: "month",
            onExceed: "block",
            windowStart: "2026-09-01T00:00:00+08:00",
            windowEnd: "2026-10-01T00:00:00+08:00",
            resetAt: "2026-10-01T00:00:00+08:00",
            limits: { maxPages: 100, maxInputTokens: null, maxOutputTokens: null, maxVariations: 10 },
            used: { pages: 100, inputTokens: 5, outputTokens: 0, variations: 1 },
            breaches: [{ limitName: "max_pages", used: 100, limit: 100, blocking: true }],
          },
        ],
      },
      isPending: false,
      isError: false,
      error: null,
      refetch: () => {},
    });
    await act(async () => setPool("biz"));
    expect(document.querySelector("[data-quotas-audience]")?.getAttribute("data-quotas-audience")).toBe("school");
    expect(api.quotas).not.toHaveBeenCalled();
    const text = document.body.textContent ?? "";
    expect(text).toContain("每月额度");
    expect(text).toContain("不限");
    expect(text).toContain("联系平台运营");
    expect(document.querySelector('[data-quota-banner="blocking"]')?.textContent).toContain("quota_exceeded");
    expect(document.querySelector("button")).toBeNull();
    expect(text).not.toContain("新增配额");
    expect(document.querySelector("[data-quota-blocking]")).toBeNull();
  });

  it("校管：没有配额时说明「本校没有额度限制」", async () => {
    setPool("biz");
    api.quotaStatus.mockReturnValue({ data: { quotas: [] }, isPending: false, isError: false, error: null, refetch: () => {} });
    await render();
    expect(document.body.textContent).toContain("本校没有额度限制");
  });
});
