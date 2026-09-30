// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiClient from "@jianti/api-client";
import { createUiMount, type UiMounted } from "@jianti/ui/test-utils";

const hook = vi.hoisted(() => ({ result: {} as Record<string, unknown>, refetch: vi.fn() }));

vi.mock("@jianti/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiClient>();
  return { ...actual, usePlatformHealth: () => ({ ...hook.result, refetch: hook.refetch }) };
});

import { PLATFORM_HEALTH_REFETCH_MS } from "@jianti/api-client";

import HealthPage from "./HealthPage";

const ok = { status: "ok", metrics: {}, latencyMs: 4 };
function payload(overrides: Record<string, unknown> = {}, status = "ok") {
  return {
    status,
    checkedAt: "2026-09-30T12:00:00Z",
    checks: {
      database: ok,
      redis: ok,
      storage: { status: "ok", metrics: { buckets: 3 } },
      queue: {
        status: "ok",
        metrics: {
          extractionPending: 2,
          extractionRunning: 1,
          extractionStaleLeases: 0,
          extractionOldestPendingAgeSeconds: 120,
          extractionWorkerAlive: true,
          gradingPending: 0,
          gradingRunning: 0,
          gradingStaleLeases: 0,
          gradingOldestPendingAgeSeconds: null,
          gradingWorkerAlive: false,
          circuitPausedTenants: 1,
        },
      },
      failedJobs: { status: "ok", metrics: { extractionFailed24h: 0, gradingFailed24h: 1 } },
      disk: { status: "ok", metrics: { freeBytes: 2 * 1024 ** 3, totalBytes: 10 * 1024 ** 3, freePercent: 20 } },
      models: {
        status: "degraded",
        detail: "有模型未测试、测试过期或最近一次测试失败",
        metrics: {},
        items: [
          { id: "m1", displayName: "主力模型", model: "gpt-x", lastTestStatus: "failed", lastTestedAt: null, stale: true },
        ],
      },
      ...overrides,
    },
  };
}

let mounted: UiMounted;
beforeEach(() => {
  mounted = createUiMount();
  hook.refetch.mockClear();
});
afterEach(async () => {
  await mounted.unmount();
});

const text = () => mounted.container.textContent ?? "";
const buttonByText = (label: string) =>
  Array.from(mounted.container.querySelectorAll("button")).find((b) => b.textContent?.includes(label))!;

describe("HealthPage", () => {
  it("渲染横幅、卡片、队列与模型表；down 才是红圈文案", async () => {
    hook.result = {
      data: payload({ database: { status: "down", detail: "数据库不可用", metrics: {} } }, "down"),
      isPending: false,
      isError: false,
      isFetching: false,
      dataUpdatedAt: Date.parse("2026-09-30T12:00:05Z"),
    };
    await mounted.render(<HealthPage />);
    expect(text()).toContain("最后刷新于");
    expect(text()).toContain("有检查失败，需要运营处理");
    const db = mounted.container.querySelector('[data-check="database"]')!;
    expect(db.className).toContain("tone-down");
    expect(db.textContent).toContain("需要运营处理");
    const disk = mounted.container.querySelector('[data-check="disk"]')!;
    expect(disk.textContent).toContain("2.0 GB");
    expect(disk.textContent).toContain("20%");
    expect(text()).toContain("熔断暂停的租户：1 个");
    expect(text()).toContain("无心跳");
    expect(text()).toContain("主力模型");
    expect(text()).toContain("已过期");
  });

  it("单项检查缺失时该卡降级展示，其余照常", async () => {
    const data = payload();
    delete (data.checks as Record<string, unknown>).redis;
    hook.result = { data, isPending: false, isError: false, isFetching: false, dataUpdatedAt: 1 };
    await mounted.render(<HealthPage />);
    expect(text()).toContain("这一项本次没有返回结果");
    expect(mounted.container.querySelector('[data-check="database"]')).not.toBeNull();
  });

  it("端点自身失败：错误空状态 + 重试按钮触发 refetch", async () => {
    hook.result = { data: undefined, isPending: false, isError: true, isFetching: false, dataUpdatedAt: 0 };
    await mounted.render(<HealthPage />);
    expect(text()).toContain("无法获取系统健康信息");
    await act(async () => buttonByText("重试").click());
    expect(hook.refetch).toHaveBeenCalledTimes(1);
  });

  it("刷新失败但有旧数据：保留旧结果并提示", async () => {
    hook.result = { data: payload(), isPending: false, isError: true, isFetching: false, dataUpdatedAt: 1 };
    await mounted.render(<HealthPage />);
    expect(text()).toContain("最近一次刷新失败");
    expect(mounted.container.querySelector('[data-check="database"]')).not.toBeNull();
  });

  it("手动刷新按钮；自动刷新间隔为 30 秒", async () => {
    hook.result = { data: payload(), isPending: false, isError: false, isFetching: false, dataUpdatedAt: 1 };
    await mounted.render(<HealthPage />);
    await act(async () => buttonByText("刷新").click());
    expect(hook.refetch).toHaveBeenCalled();
    expect(PLATFORM_HEALTH_REFETCH_MS).toBe(30_000);
  });
});
