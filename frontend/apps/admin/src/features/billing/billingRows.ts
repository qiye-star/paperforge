/**
 * 运营账单的纯逻辑：把 `GET /platform/usage` 的 items/subtotals/totals 展平成表格行，并算出「每租户费用」柱图数据。
 * 关键规则（docs/rebuild/14 §2.4）：`costCny === null` 是「未定价」，不是 0——求和时全为 null 才是 null，
 * 只要有一个已定价的值就是已定价部分之和（另附「其中 N 次调用未定价」）。
 */
import type { PlatformUsageRow, PlatformUsageScope, PlatformUsageSubtotal, PlatformUsageSummary } from "@jianti/api-client";

export const DELETED_MODEL_LABEL = "已删除模型";

export const SCOPE_LABELS: Record<PlatformUsageScope, string> = {
  platform: "平台模型",
  tenant: "学校自带",
  personal: "教师自带",
};

/** 求和：全是 null 才是 null（整体未定价）；否则是已定价部分之和。 */
export function sumCost(values: ReadonlyArray<number | null>): number | null {
  let total: number | null = null;
  for (const value of values) if (value !== null) total = (total ?? 0) + value;
  return total;
}

export interface ModelLabel {
  name: string;
  /** 副标题：`provider:model`。 */
  sub: string;
}

/** 已删除的配置桶统一叫「已删除模型」并附 `provider:model`（彼此才分得开）；否则用配置显示名。 */
export function modelLabel(row: Pick<PlatformUsageRow, "deleted" | "displayName" | "provider" | "model">): ModelLabel {
  const sub = `${row.provider}:${row.model}`;
  if (row.deleted || row.displayName === null) return { name: DELETED_MODEL_LABEL, sub };
  return { name: row.displayName, sub };
}

export type BillingRowKind = "model" | "subtotal" | "total";

export interface BillingRow {
  key: string;
  kind: BillingRowKind;
  tenantId: string | null;
  tenantName: string | null;
  /** 同一租户的连续行里只有第一行显示租户名。 */
  showTenant: boolean;
  scope: PlatformUsageScope;
  name: string;
  /** 副标题：`provider:model`；小计/合计行为 null。 */
  sub: string | null;
  deleted: boolean;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  pages: number;
  costCny: number | null;
  unpricedRecordCount: number;
}

function subtotalRow(item: PlatformUsageSubtotal, kind: "subtotal" | "total"): BillingRow {
  const scope = SCOPE_LABELS[item.scope];
  return {
    key: `${kind}:${item.tenantId ?? "all"}:${item.scope}`,
    kind,
    tenantId: item.tenantId,
    tenantName: item.tenantName,
    showTenant: false,
    scope: item.scope,
    name: kind === "total" ? `合计 · ${scope}` : `小计 · ${scope}`,
    sub: null,
    deleted: false,
    inputTokens: item.inputTokens,
    outputTokens: item.outputTokens,
    cachedTokens: item.cachedTokens,
    pages: item.pages,
    costCny: item.costCny,
    unpricedRecordCount: item.unpricedRecordCount,
  };
}

/** 按租户分组（保持服务端顺序）：模型行 → 该租户的小计行；最后是全平台合计行。 */
export function buildBillingRows(summary: PlatformUsageSummary): BillingRow[] {
  const order: string[] = [];
  const byTenant = new Map<string, PlatformUsageRow[]>();
  for (const item of summary.items) {
    if (!byTenant.has(item.tenantId)) {
      byTenant.set(item.tenantId, []);
      order.push(item.tenantId);
    }
    byTenant.get(item.tenantId)!.push(item);
  }
  const rows: BillingRow[] = [];
  for (const tenantId of order) {
    const items = byTenant.get(tenantId)!;
    items.forEach((item, index) => {
      const label = modelLabel(item);
      rows.push({
        key: `model:${item.tenantId}:${item.scope}:${item.profileKey}`,
        kind: "model",
        tenantId: item.tenantId,
        tenantName: item.tenantName,
        showTenant: index === 0,
        scope: item.scope,
        name: label.name,
        sub: label.sub,
        deleted: item.deleted,
        inputTokens: item.inputTokens,
        outputTokens: item.outputTokens,
        cachedTokens: item.cachedTokens,
        pages: item.pages,
        costCny: item.costCny,
        unpricedRecordCount: item.unpricedRecordCount,
      });
    });
    for (const subtotal of summary.subtotals.filter((entry) => entry.tenantId === tenantId)) {
      rows.push(subtotalRow(subtotal, "subtotal"));
    }
  }
  for (const total of summary.totals) rows.push(subtotalRow(total, "total"));
  return rows;
}

export interface TenantCostBar {
  tenantId: string;
  tenantName: string;
  /** null = 该租户整体未定价（不画柱，图下方单独注明）。 */
  costCny: number | null;
  /** 有未定价调用但也有已定价部分：柱画成斜纹，提示「实际更高」。 */
  partiallyUnpriced: boolean;
  unpricedRecordCount: number;
}

/** 每租户费用（跨 scope 相加），按费用从高到低，未定价的排最后。 */
export function tenantCostBars(summary: PlatformUsageSummary): TenantCostBar[] {
  const groups = new Map<string, { name: string; costs: Array<number | null>; unpriced: number }>();
  for (const entry of summary.subtotals) {
    if (entry.tenantId === null) continue;
    const group = groups.get(entry.tenantId) ?? { name: entry.tenantName ?? "", costs: [], unpriced: 0 };
    group.costs.push(entry.costCny);
    group.unpriced += entry.unpricedRecordCount;
    groups.set(entry.tenantId, group);
  }
  const bars: TenantCostBar[] = [...groups.entries()].map(([tenantId, group]) => {
    const costCny = sumCost(group.costs);
    return {
      tenantId,
      tenantName: group.name,
      costCny,
      partiallyUnpriced: costCny !== null && group.unpriced > 0,
      unpricedRecordCount: group.unpriced,
    };
  });
  return bars.sort((a, b) => (b.costCny ?? -1) - (a.costCny ?? -1));
}
