/** 题目可见性（共享 / 取消共享）的请求形状；失效沿用 `invalidateBankAndQuestions`（questionBulk.test.ts 已钉）。 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import { setQuestionsVisibility } from "./questionVisibility";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("setQuestionsVisibility", () => {
  it("POST /questions/visibility，body 原样，回执含 updated", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit = {}) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ updated: 2, items: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const result = await setQuestionsVisibility({ questionIds: ["q-1", "q-2"], visibility: "school" });
    expect(result.updated).toBe(2);
    expect(calls[0]!.url).toBe("/api/questions/visibility");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ questionIds: ["q-1", "q-2"], visibility: "school" });
  });
});
