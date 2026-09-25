import { beforeEach, describe, expect, it } from "vitest";

/**
 * `frontend/` 没有 jsdom（纯 Node vitest 环境），全局没有 `sessionStorage`。
 * 这里造一个最小的 `Map` 支撑的假实现，只在这个测试文件内生效，不改动生产代码。
 */
class FakeSessionStorage {
  private store = new Map<string, string>();
  getItem(key: string): string | null {
    return this.store.has(key) ? this.store.get(key)! : null;
  }
  setItem(key: string, value: string): void {
    this.store.set(key, value);
  }
  removeItem(key: string): void {
    this.store.delete(key);
  }
  clear(): void {
    this.store.clear();
  }
}

// `globalThis` 的 DOM lib 声明里 `sessionStorage` 是 `Storage`，与这个最小假实现不兼容，
// 直接写 `as { sessionStorage?: FakeSessionStorage }` 会被 tsc 判为"两侧类型都不足以覆盖"
// （TS2352）。这只是测试里的类型改写，运行时行为不变——先经过 `unknown` 再断言。
(globalThis as unknown as { sessionStorage?: FakeSessionStorage }).sessionStorage = new FakeSessionStorage();

const { peekPendingAuthApp, savePendingAuth, takePendingAuth } = await import("./storage");

describe("savePendingAuth / takePendingAuth", () => {
  beforeEach(() => {
    (sessionStorage as unknown as FakeSessionStorage).clear();
  });

  it("一次性消费：读取后立即清空", () => {
    savePendingAuth("teacher", { codeVerifier: "v", state: "s", returnTo: "/bank" });
    expect(takePendingAuth("teacher")).toEqual({ codeVerifier: "v", state: "s", returnTo: "/bank" });
    expect(takePendingAuth("teacher")).toBeNull();
  });

  it("不同 app 各自独立存储", () => {
    savePendingAuth("admin", { codeVerifier: "v1", state: "s1", returnTo: "/tenants" });
    savePendingAuth("admin-ops", { codeVerifier: "v2", state: "s2", returnTo: "/health" });
    expect(takePendingAuth("admin")?.state).toBe("s1");
    expect(takePendingAuth("admin-ops")?.state).toBe("s2");
  });
});

describe("peekPendingAuthApp", () => {
  beforeEach(() => {
    (sessionStorage as unknown as FakeSessionStorage).clear();
  });

  it("按 state 精确匹配候选中对应的 app，不消费记录", () => {
    savePendingAuth("admin-ops", { codeVerifier: "v", state: "state-ops", returnTo: "/health" });

    const resolved = peekPendingAuthApp(["admin", "admin-ops"], "state-ops");

    expect(resolved).toBe("admin-ops");
    // 非消费：takePendingAuth 之后仍然能读到同一条记录。
    expect(takePendingAuth("admin-ops")?.state).toBe("state-ops");
  });

  it("两个候选都有残留记录时，只认 state 匹配的那一个", () => {
    savePendingAuth("admin", { codeVerifier: "v1", state: "state-biz", returnTo: "/tenants" });
    savePendingAuth("admin-ops", { codeVerifier: "v2", state: "state-ops", returnTo: "/health" });

    expect(peekPendingAuthApp(["admin", "admin-ops"], "state-ops")).toBe("admin-ops");
    expect(peekPendingAuthApp(["admin", "admin-ops"], "state-biz")).toBe("admin");
  });

  it("没有候选匹配这个 state 时返回 null", () => {
    savePendingAuth("admin", { codeVerifier: "v", state: "stale-state", returnTo: "/tenants" });
    expect(peekPendingAuthApp(["admin", "admin-ops"], "current-state")).toBeNull();
  });
});
