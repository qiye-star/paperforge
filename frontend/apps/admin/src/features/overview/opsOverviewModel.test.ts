/** 「需要运营处理」清单：红圈只给真要动手的事。 */
import { describe, expect, it } from "vitest";

import { attentionItems, type AttentionInput } from "./opsOverviewModel";

const CALM: AttentionInput = { health: "ok", blockingTenants: 0, pendingAdoption: 0 };
const byKey = (input: AttentionInput) => Object.fromEntries(attentionItems(input).map((item) => [item.key, item]));

describe("attentionItems", () => {
  it("is empty when everything is fine", () => {
    expect(attentionItems(CALM)).toEqual([]);
  });

  it("health down and blocking quotas are the only red-circle items", () => {
    const items = byKey({ health: "down", blockingTenants: 3, pendingAdoption: 9 });
    expect(items.health!.kind).toBe("attention");
    expect(items.quota!.kind).toBe("attention");
    expect(items.quota!.title).toContain("3 个租户");
    expect(items.adoption!.kind).toBe("queued");
  });

  it("degraded health and an unreadable health check are amber, never red", () => {
    expect(byKey({ ...CALM, health: "degraded" }).health!.kind).toBe("notice");
    expect(byKey({ health: undefined, healthFailed: true, blockingTenants: 0, pendingAdoption: 0 }).health!.kind).toBe("notice");
  });

  it("a still-loading health check produces nothing", () => {
    expect(attentionItems({ health: undefined, blockingTenants: 0, pendingAdoption: 0 })).toEqual([]);
  });

  it("marks the blocking count as a lower bound when only the first page was read", () => {
    expect(byKey({ ...CALM, blockingTenants: 12, blockingIsLowerBound: true }).quota!.title).toContain("至少 12");
  });

  it("links each item to the page that resolves it", () => {
    const items = byKey({ health: "down", blockingTenants: 1, pendingAdoption: 2 });
    expect([items.health!.to, items.quota!.to, items.adoption!.to]).toEqual(["/health", "/quotas", "/public-bank"]);
  });
});
