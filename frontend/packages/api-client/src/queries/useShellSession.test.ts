/**
 * `useShellSession` 的租户切换缓存重置（final-review-C M6，残留轮修正）。只测独立导出的纯函数
 * `resetSessionQueryCache`——`useShellSession()` 本身是 `useState`/`useEffect`/`useQueryClient`
 * 的胶水，脱离渲染调不动，这层不再单独渲染测（同 `questionBulk.ts`/`bank.ts` 的既有先例）。
 * `onSwitchTenant` 本身——挂载中的观察者是否真的重新拉取——见 `useShellSession.react.test.tsx`。
 */
import { describe, expect, it } from "vitest";
import { QueryClient } from "@tanstack/react-query";

import { resetSessionQueryCache } from "./useShellSession";

describe("resetSessionQueryCache", () => {
  it("把每条缓存重置回初始状态（data 变回 undefined，但查询本身留在缓存里）——`qk.*` 没有一个 key 带租户 id，切换后整份缓存都属于切换前的租户", () => {
    const client = new QueryClient();
    client.setQueryData(["bank", "overview", { subject: "数学" }], { items: [] });
    client.setQueryData(["tenant", "settings"], { teacherMode: "personal" });
    expect(client.getQueryData(["bank", "overview", { subject: "数学" }])).toBeDefined();

    resetSessionQueryCache(client);

    expect(client.getQueryData(["bank", "overview", { subject: "数学" }])).toBeUndefined();
    expect(client.getQueryData(["tenant", "settings"])).toBeUndefined();
    // 与旧的 clear() 不同：query 还在缓存里（只是重置回了初始状态），不是被整条摘掉——这正是
    // "挂载中的观察者会被通知、活跃 query 会被自动重新拉取"成立的前提。真正带挂载观察者的场景见
    // useShellSession.react.test.tsx（那边证明了 clear() 不通知观察者，是残留轮要修的回归）。
    expect(client.getQueryCache().getAll().map((query) => query.queryKey)).toEqual([
      ["bank", "overview", { subject: "数学" }],
      ["tenant", "settings"],
    ]);
  });
});
