// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";

import { answerKeys, countKinds, formatScore, resultKind } from "./resultKind";
import { hasRevealed, markRevealed, REVEALED_STORAGE_KEY } from "./revealOnce";

describe("resultKind", () => {
  it("满分 = right，得分率 ≥ 0.6 = part，< 0.6 = miss（与错题入本同一口径）", () => {
    expect(resultKind(10, 10)).toBe("right");
    expect(resultKind(6, 10)).toBe("part");
    expect(resultKind(5.5, 10)).toBe("miss");
    expect(resultKind(0, 10)).toBe("miss");
    expect(resultKind(null, 10)).toBe("miss");
    expect(resultKind(0, 0)).toBe("right");
  });

  it("countKinds / formatScore / answerKeys", () => {
    expect(countKinds(["right", "miss", "miss"])).toEqual({ right: 1, part: 0, miss: 2 });
    expect(formatScore(92)).toBe("92");
    expect(formatScore(7.5)).toBe("7.5");
    expect(formatScore(null)).toBe("—");
    expect(answerKeys("A、C", "multiple")).toEqual(["A", "C"]);
    expect(answerKeys("c", "single")).toEqual(["C"]);
    expect(answerKeys("|a|", "answer")).toEqual([]);
  });
});

describe("revealOnce", () => {
  afterEach(() => window.localStorage.clear());

  it("记下后再读为已揭晓；坏数据当作没看过", () => {
    expect(hasRevealed("x")).toBe(false);
    markRevealed("x");
    expect(hasRevealed("x")).toBe(true);
    window.localStorage.setItem(REVEALED_STORAGE_KEY, "{not json");
    expect(hasRevealed("x")).toBe(true); // 解析失败 → 抛错 → 当作看过，不演
    window.localStorage.setItem(REVEALED_STORAGE_KEY, JSON.stringify({ a: 1 }));
    expect(hasRevealed("x")).toBe(false);
  });
});
