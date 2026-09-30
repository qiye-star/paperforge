import type { PlatformQuota } from "@jianti/api-client";

export function platformQuota(overrides: Partial<PlatformQuota> = {}): PlatformQuota {
  return {
    tenantId: "tenant-a",
    tenantName: "第一中学",
    tenantStatus: "active",
    period: "month",
    onExceed: "block",
    windowStart: "2026-09-01T00:00:00+08:00",
    windowEnd: "2026-10-01T00:00:00+08:00",
    resetAt: "2026-10-01T00:00:00+08:00",
    limits: { maxPages: 5000, maxInputTokens: 50_000_000, maxOutputTokens: null, maxVariations: null },
    used: { pages: 3210, inputTokens: 31_200_000, outputTokens: 100, variations: 88 },
    breaches: [],
    breaching: false,
    ...overrides,
  };
}
