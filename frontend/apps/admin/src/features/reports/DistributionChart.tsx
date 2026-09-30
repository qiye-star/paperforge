/**
 * 分数分布柱图（Recharts）。桶（标签 / 计数）完全来自服务端，这里不重新分桶；系列色取 `useThemeColors`。
 * 全部桶为 0 时不画零高度的柱，写「暂无数据」（还没有已评提交）。
 */
import { ChartColumn } from "lucide-react";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

import type { DistributionBucket } from "@jianti/api-client";
import { useThemeColors } from "@jianti/ui";

import { distributionData, distributionIsEmpty, NO_DATA_TEXT, type DistributionDatum } from "./reportsModel";

const COLOR_TOKENS = ["c-blue", "text-3", "line-2", "primary"] as const;

/** 悬停提示。单独导出，方便脱离 Recharts 测试。 */
export function DistributionTooltipContent({ datum }: { datum: DistributionDatum | undefined }) {
  if (!datum) return null;
  return (
    <div className="report-tooltip" role="tooltip">
      <div className="report-tooltip-head">得分率 {datum.label}</div>
      <b>{datum.count} 份</b>
    </div>
  );
}

export function DistributionChart({ buckets, label }: { buckets: readonly DistributionBucket[]; label: string }) {
  const colors = useThemeColors(COLOR_TOKENS);
  if (distributionIsEmpty(buckets)) {
    return (
      <div className="report-chart-empty" data-distribution-empty="">
        <ChartColumn size={22} aria-hidden="true" />
        <strong>{NO_DATA_TEXT}</strong>
        <span>还没有已批改的提交，批改后这里会出现得分率分布。</span>
      </div>
    );
  }
  const data = distributionData(buckets);
  const axisTick = { fill: colors["text-3"], fontSize: 12 };
  return (
    <div className="report-chart" role="img" aria-label={label} style={{ height: 240 }}>
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 8, right: 12, bottom: 4, left: 0 }}>
          <CartesianGrid vertical={false} stroke={colors["line-2"]} />
          <XAxis dataKey="label" tickLine={false} axisLine={{ stroke: colors["line-2"] }} tick={axisTick} />
          <YAxis allowDecimals={false} tickLine={false} axisLine={false} tick={axisTick} width={36} />
          <Tooltip
            cursor={{ fill: `color-mix(in srgb, ${colors.primary} 6%, transparent)` }}
            isAnimationActive={false}
            content={({ payload }) => <DistributionTooltipContent datum={payload?.[0]?.payload as DistributionDatum | undefined} />}
          />
          <Bar dataKey="count" fill={colors["c-blue"]} maxBarSize={44} radius={[3, 3, 0, 0]} isAnimationActive={false} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
