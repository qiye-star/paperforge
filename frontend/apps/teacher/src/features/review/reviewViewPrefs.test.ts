/**
 * `reviewViewPrefs.ts` —— 「显示连线」只记在本机（docs/rebuild/10e §四.3）：默认开；读写 `localStorage` 失败一律不抛。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { readShowConnectors, writeShowConnectors } from "./reviewViewPrefs";

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => void values.delete(key),
    setItem: (key, value) => void values.set(key, value),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("显示连线的本机偏好", () => {
  it("没存过＝开；存了关就是关，再存开又回来", () => {
    vi.stubGlobal("localStorage", memoryStorage());
    expect(readShowConnectors()).toBe(true);
    writeShowConnectors(false);
    expect(readShowConnectors()).toBe(false);
    writeShowConnectors(true);
    expect(readShowConnectors()).toBe(true);
  });

  it("localStorage 读写都抛错（隐私模式 / 禁用站点数据）：读退回默认开，写静默失败", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    });
    expect(readShowConnectors()).toBe(true);
    expect(() => writeShowConnectors(false)).not.toThrow();
  });

  it("访问 localStorage 本身就抛错也不影响", () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new Error("SecurityError");
      },
    });
    try {
      expect(readShowConnectors()).toBe(true);
      expect(() => writeShowConnectors(true)).not.toThrow();
    } finally {
      if (original) Object.defineProperty(globalThis, "localStorage", original);
      else delete (globalThis as { localStorage?: Storage }).localStorage;
    }
  });
});
