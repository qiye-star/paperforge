import { ChartColumn } from "lucide-react";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

import { axisMoney, axisNumber, dayLabel, money, monthLabel, tokenText } from "./format";
import { seriesValue, showDayTick, type ChartModel, type ChartRow, type ChartSeries, type UsageMetric } from "./usageSeries";

// 与 tokens.css 的 --text-3 / --line / --line-strong / --primary-ring 对齐（Recharts 的 SVG 属性不认 CSS 变量）。
const AXIS_TICK = { fill: "#646A73", fontSize: 12 };

function valueText(metric: UsageMetric, value: number): string {
  return metric === "tokens" ? tokenText(value) : money(value);
}

export interface UsageTooltipContentProps {
  row: ChartRow | undefined;
  series: readonly ChartSeries[];
  metric: UsageMetric;
}

/** 悬停某一天时的明细：当天每个模型的值与合计。单独导出，方便脱离 Recharts 测试。 */
export function UsageTooltipContent({ row, series, metric }: UsageTooltipContentProps) {
  if (!row) return null;
  const lines = series.filter((entry) => seriesValue(row, entry) > 0 || row.unpriced.includes(entry.profileKey));
  return (
    <div className="usage-rechart-tooltip" role="tooltip">
      <div className="usage-rechart-tooltip-head">{dayLabel(row.date)}</div>
      {lines.length === 0 ? (
        <p className="usage-rechart-tooltip-empty">当天没有调用</p>
      ) : (
        <ul>
          {lines.map((entry) => {
            const value = seriesValue(row, entry);
            const unpricedOnly = metric === "cost" && value === 0 && row.unpriced.includes(entry.profileKey);
            return (
              <li key={entry.profileKey}>
                <i style={{ background: entry.color }} />
                <span>{entry.label}</span>
                <b>{unpricedOnly ? "未定价" : valueText(metric, value)}</b>
              </li>
            );
          })}
        </ul>
      )}
      <small>当日合计：{valueText(metric, row.total)}</small>
    </div>
  );
}

export interface UsageDailyChartProps {
  chart: ChartModel;
  metric: UsageMetric;
  month: string;
}

export function UsageDailyChart({ chart, metric, month }: UsageDailyChartProps) {
  const dayCount = chart.rows.length;
  const pricedNothing = chart.hasCalls && metric === "cost" && chart.maximum === 0;

  return (
    <div className="usage-chart-shell">
      <div className="usage-chart-scroll">
        <div
          className="usage-rechart"
          role="img"
          aria-label={`${monthLabel(month)}按日期与模型堆叠统计的${metric === "tokens" ? "Token" : "费用"}图表`}
        >
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={chart.rows} margin={{ top: 18, right: 18, bottom: 6, left: 4 }}>
              <CartesianGrid vertical={false} stroke="#E3E5E8" />
              <XAxis
                dataKey="day"
                interval={0}
                tickLine={false}
                axisLine={{ stroke: "#C9CDD4" }}
                tick={AXIS_TICK}
                tickFormatter={(day: number) => (showDayTick(day, dayCount) ? String(day) : "")}
              />
              <YAxis
                width={68}
                tickLine={false}
                axisLine={false}
                tick={AXIS_TICK}
                allowDecimals={metric === "cost"}
                domain={[0, chart.maximum > 0 ? "auto" : 1]}
                tickFormatter={(value: number) =>
                  metric === "tokens" ? axisNumber(value, chart.maximum) : axisMoney(value)
                }
              />
              <Tooltip
                cursor={{ fill: "rgba(30, 79, 145, 0.06)" }}
                isAnimationActive={false}
                content={({ label }) => (
                  <UsageTooltipContent
                    row={typeof label === "number" ? chart.rows[label - 1] : undefined}
                    series={chart.series}
                    metric={metric}
                  />
                )}
              />
              {chart.series.map((entry) => (
                <Bar
                  key={entry.profileKey}
                  dataKey={entry.dataKey}
                  name={entry.label}
                  stackId="usage"
                  fill={entry.color}
                  maxBarSize={18}
                />
              ))}
            </BarChart>
          </ResponsiveContainer>
        </div>
        {!chart.hasCalls ? (
          <div className="chart-empty">
            <ChartColumn size={22} />
            <strong>本月还没有调用记录</strong>
            <span>新的调用完成后，用量会按模型出现在这里。</span>
          </div>
        ) : pricedNothing ? (
          <div className="chart-empty">
            <ChartColumn size={22} />
            <strong>本月的调用都未定价</strong>
            <span>在模型配置里填写单价后，之后的调用才会估算费用。</span>
          </div>
        ) : null}
      </div>
      <div className="usage-legend">
        {chart.series.map((entry) => (
          <span key={entry.profileKey}>
            <i style={{ background: entry.color }} />
            {entry.label}
          </span>
        ))}
        {metric === "cost" && chart.hasUnpriced && !pricedNothing ? (
          <span className="usage-legend-note">部分调用未定价，未计入费用柱</span>
        ) : null}
      </div>
    </div>
  );
}
