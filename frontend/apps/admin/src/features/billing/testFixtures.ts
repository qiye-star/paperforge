import type { PlatformUsageRow, PlatformUsageSubtotal, PlatformUsageSummary } from "@jianti/api-client";

export function usageRow(overrides: Partial<PlatformUsageRow> = {}): PlatformUsageRow {
  return {
    tenantId: "tenant-a",
    tenantName: "第一中学",
    scope: "platform",
    month: "2026-09",
    profileKey: "profile-1",
    displayName: "识题主力",
    provider: "zhipu",
    model: "glm-4v",
    deleted: false,
    inputTokens: 1000,
    outputTokens: 200,
    cachedTokens: 0,
    pages: 10,
    costCny: 1.5,
    unpricedRecordCount: 0,
    ...overrides,
  };
}

export function subtotal(overrides: Partial<PlatformUsageSubtotal> = {}): PlatformUsageSubtotal {
  return {
    tenantId: "tenant-a",
    tenantName: "第一中学",
    scope: "platform",
    inputTokens: 1000,
    outputTokens: 200,
    cachedTokens: 0,
    pages: 10,
    costCny: 1.5,
    unpricedRecordCount: 0,
    ...overrides,
  };
}

export function usageSummary(): PlatformUsageSummary {
  return {
    month: "2026-09",
    items: [
      usageRow({ costCny: 12.5 }),
      usageRow({
        profileKey: "deleted:openai:gpt-x",
        displayName: null,
        deleted: true,
        provider: "openai",
        model: "gpt-x",
        costCny: null,
        unpricedRecordCount: 3,
      }),
      usageRow({ tenantId: "tenant-b", tenantName: "实验小学", profileKey: "profile-2", costCny: null, unpricedRecordCount: 2 }),
    ],
    subtotals: [
      subtotal({ costCny: 12.5, unpricedRecordCount: 3 }),
      subtotal({ tenantId: "tenant-b", tenantName: "实验小学", costCny: null, unpricedRecordCount: 2 }),
    ],
    totals: [subtotal({ tenantId: null, tenantName: null, costCny: 12.5, unpricedRecordCount: 5 })],
  };
}
