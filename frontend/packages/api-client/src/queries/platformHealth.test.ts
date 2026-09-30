import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import { qk } from "./keys";
import {
  fetchPlatformHealth,
  PLATFORM_HEALTH_REFETCH_MS,
  platformHealthQueryOptions,
} from "./platformHealth";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("platformHealth", () => {
  it("GET /platform/health 并原样返回响应", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        calls.push(url);
        return new Response(JSON.stringify({ status: "ok", checkedAt: "2026-09-30T00:00:00Z", checks: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const out = await fetchPlatformHealth();
    expect(out.status).toBe("ok");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/\/platform\/health$/);
  });

  it("每 30 秒刷新、后台标签页暂停、不重试", () => {
    const options = platformHealthQueryOptions();
    expect(options.refetchInterval).toBe(30_000);
    expect(PLATFORM_HEALTH_REFETCH_MS).toBe(30_000);
    expect(options.refetchIntervalInBackground).toBe(false);
    expect(options.retry).toBe(false);
    expect(options.queryKey).toEqual(qk.platformHealth());
  });
});
