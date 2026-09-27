/** 用量页测试共用的契约样本（只被 *.test.ts(x) 引用）。 */
import type { QuotaPeriodStatus, UsageProfileSummary, UsageRecord, UsageSummary } from "@jianti/api-client";

export function profileSummary(over: Partial<UsageProfileSummary> & { profileKey: string }): UsageProfileSummary {
  return {
    displayName: "主力模型",
    deleted: false,
    provider: "openai",
    model: "gpt-4o",
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    cachedOutputTokens: 0,
    totalTokens: 0,
    callCount: 0,
    costCny: null,
    processedPages: 0,
    pricedPages: 0,
    pageCostCny: 0,
    averageCostPerPage: null,
    todayTokens: 0,
    todayCostCny: null,
    ...over,
  };
}

export function usageSummary(over: Partial<UsageSummary> = {}): UsageSummary {
  return {
    month: "2026-09",
    today: "2026-09-26",
    items: [],
    totals: {
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cachedOutputTokens: 0,
      totalTokens: 0,
      callCount: 0,
      costCny: null,
      processedPages: 0,
      pricedPages: 0,
      averageCostPerPage: null,
      todayTokens: 0,
      todayCostCny: null,
    },
    daily: [],
    ...over,
  };
}

export function quotaPeriod(over: Partial<QuotaPeriodStatus> = {}): QuotaPeriodStatus {
  return {
    period: "month",
    onExceed: "block",
    windowStart: "2026-08-31T16:00:00Z",
    windowEnd: "2026-09-30T16:00:00Z",
    resetAt: "2026-09-30T16:00:00Z",
    limits: { maxPages: 100, maxVariations: null, maxInputTokens: null, maxOutputTokens: null },
    used: { pages: 40, variations: 3, inputTokens: 1000, outputTokens: 500 },
    breaches: [],
    ...over,
  };
}

export function usageRecord(over: Partial<UsageRecord> & { id: string }): UsageRecord {
  return {
    modelProfileId: "p1",
    userId: "u1",
    scope: "personal",
    documentId: null,
    pageNumber: null,
    pageCount: 1,
    purpose: "page_extraction",
    provider: "openai",
    model: "gpt-4o",
    inputTokens: 1200,
    outputTokens: 300,
    cachedInputTokens: 0,
    cachedOutputTokens: 0,
    inputPricePerMillion: null,
    outputPricePerMillion: null,
    cachedInputPricePerMillion: null,
    cachedOutputPricePerMillion: null,
    costCny: 0.012,
    createdAt: "2026-09-25T06:30:00Z",
    profileDisplayName: "主力模型",
    userDisplayName: "王老师",
    ...over,
  };
}
