/**
 * `useShellSession` 的租户切换缓存失效（final-review-C M6）。只测独立导出的纯函数
 * `clearSessionQueryCache`——`useShellSession()` 本身是 `useState`/`useEffect`/`useQueryClient`
 * 的胶水，脱离渲染调不动，这层不再单独渲染测（同 `questionBulk.ts`/`bank.ts` 的既有先例）。
 */
import { describe, expect, it } from "vitest";
import { QueryClient } from "@tanstack/react-query";

import { clearSessionQueryCache } from "./useShellSession";

describe("clearSessionQueryCache", () => {
  it("整体清空缓存——`qk.*` 没有一个 key 带租户 id，切换后整份缓存都属于切换前的租户", () => {
    const client = new QueryClient();
    client.setQueryData(["bank", "overview", { subject: "数学" }], { items: [] });
    client.setQueryData(["tenant", "settings"], { teacherMode: "personal" });
    expect(client.getQueryData(["bank", "overview", { subject: "数学" }])).toBeDefined();

    clearSessionQueryCache(client);

    expect(client.getQueryData(["bank", "overview", { subject: "数学" }])).toBeUndefined();
    expect(client.getQueryData(["tenant", "settings"])).toBeUndefined();
    expect(client.getQueryCache().getAll()).toHaveLength(0);
  });
});
