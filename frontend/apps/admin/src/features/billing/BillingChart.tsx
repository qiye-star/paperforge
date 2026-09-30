/**
 * 每租户费用柱图（Recharts，横向柱，系列色取 `useThemeColors`）。
 * 未定价不是 0：整体未定价的租户不画柱（图下方单独列名），部分未定价的租户画斜纹柱并在提示里说明。
 */
import { ChartColumn } from "lucide-react";
import { Bar, BarChart, CartesianGrid, Cell, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

import { useThemeColors } from "@jianti/ui";

import type { TenantCostBar } from "./billingRows";
import { axisMoney, exactNumber, money, UNPRICED_TEXT } from "./format";

const ROW_HEIGHT = 34;
const HATCH_ID = "billing-hatch";
const COLOR_TOKENS = ["c-blue", "surface", "text-3", "line-2", "primary"] as const;

export interface BillingTooltipContentProps {
  bar: TenantCostBar | undefined;
}

/** 悬停某租户时的提示。单独导出，方便脱离 Recharts 测试。 */
export function BillingTooltipContent({ bar }: BillingTooltipContentProps) {
  if (!bar) return null;
  return (
    <div className="billing-tooltip" role="tooltip">
      <div className="billing-tooltip-head">{bar.tenantName}</div>
      <b>{bar.costCny === null ? UNPRICED_TEXT : money(bar.costCny)}</b>
      {bar.partiallyUnpriced ? <small>另有 {exactNumber(bar.unpricedRecordCount)} 次调用未定价，实际费用更高</small> : null}
    </div>
  );
}

export interface BillingChartProps {
  bars: readonly TenantCostBar[];
  month: string;
}

export function BillingChart({ bars, month }: BillingChartProps) {
  const colors = useThemeColors(COLOR_TOKENS);
  const priced = bars.filter((bar) => bar.costCny !== null);
  const unpriced = bars.filter((bar) => bar.costCny === null);
  const partial = priced.some((bar) => bar.partiallyUnpriced);
  const data = priced.map((bar) => ({ name: bar.tenantName, cost: bar.costCny, bar }));
  const axisTick = { fill: colors["text-3"], fontSize: 12 };

  return (
    <div className="billing-chart-shell">
      {data.length > 0 ? (
        <div
          className="billing-chart"
          role="img"
          aria-label={`${month} 各租户估算费用柱图`}
          style={{ height: 48 + data.length * ROW_HEIGHT }}
        >
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={data} layout="vertical" margin={{ top: 4, right: 24, bottom: 4, left: 4 }}>
              <defs>
                <pattern id={HATCH_ID} patternUnits="userSpaceOnUse" width="6" height="6" patternTransform="rotate(45)">
                  <rect width="6" height="6" fill={colors["c-blue"]} />
                  <line x1="0" y1="0" x2="0" y2="6" stroke={colors.surface} strokeWidth="2.5" />
                </pattern>
              </defs>
              <CartesianGrid horizontal={false} stroke={colors["line-2"]} />
              <XAxis type="number" tickLine={false} axisLine={false} tick={axisTick} tickFormatter={(value: number) => axisMoney(value)} />
              <YAxis type="category" dataKey="name" width={132} tickLine={false} axisLine={{ stroke: colors["line-2"] }} tick={axisTick} />
              <Tooltip
                cursor={{ fill: `color-mix(in srgb, ${colors.primary} 6%, transparent)` }}
                isAnimationActive={false}
                content={({ payload }) => <BillingTooltipContent bar={payload?.[0]?.payload?.bar as TenantCostBar | undefined} />}
              />
              <Bar dataKey="cost" maxBarSize={18} isAnimationActive={false}>
                {data.map((entry) => (
                  <Cell key={entry.bar.tenantId} fill={entry.bar.partiallyUnpriced ? `url(#${HATCH_ID})` : colors["c-blue"]} />
                ))}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>
      ) : (
        <div className="billing-chart-empty">
          <ChartColumn size={22} />
          <strong>{bars.length === 0 ? "本月还没有调用记录" : "本月的调用都未定价"}</strong>
          <span>{bars.length === 0 ? "有调用后，各租户费用会出现在这里。" : "在模型池里填写单价后，之后的调用才会估算费用。"}</span>
        </div>
      )}
      {partial ? <p className="billing-chart-note">斜纹柱：该租户还有未定价的调用，实际费用高于图中所示。</p> : null}
      {unpriced.length > 0 ? (
        <p className="billing-chart-note" data-billing-unpriced-tenants="">
          {UNPRICED_TEXT}（不画柱，也不是 0 元）：{unpriced.map((bar) => bar.tenantName).join("、")}
        </p>
      ) : null}
    </div>
  );
}
