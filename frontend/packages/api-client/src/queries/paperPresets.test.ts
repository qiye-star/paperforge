/** 组卷预设版本的请求形状（阶段 14 D3）。 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import { fetchPaperPresets } from "./paperPresets";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("fetchPaperPresets", () => {
  it("GET /paper-presets，原样返回 presets 列表", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        calls.push(url);
        return new Response(JSON.stringify({ presets: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    expect(await fetchPaperPresets()).toEqual({ presets: [] });
    expect(new URL(calls[0]!, "http://x").pathname).toBe("/api/paper-presets");
  });
});
