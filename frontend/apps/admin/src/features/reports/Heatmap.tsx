/**
 * 班级 × 知识点掌握热力图（CSS grid，不用图表库）。
 *
 * - 色阶：`HEAT_LEVELS` 的 5 级顺序色（`--primary` 与 `--surface` 按比例混合，文字取反差令牌，≥ 4.5:1）。
 * - 无数据（`rate === null`）：斜纹空格 + 悬停「暂无数据」，不进任何色阶，更不是 0%。
 * - 薄弱格（低于服务端阈值）：一圈克制的注意环（09b：红圈只表示「需要老师处理」）；文字与提示里同时写明，不只靠颜色。
 * 行 = 班级，列 = 知识点（服务端已按全校得分率从低到高排好，最薄弱的在最左）。
 */
import type { CSSProperties } from "react";

import type { SchoolMastery } from "@jianti/api-client";

import { alignRow, DEFAULT_WEAK_THRESHOLD, heatCellInfo, HEAT_LEVELS, NO_DATA_TEXT, rateText } from "./reportsModel";

const HATCH_ID = "mastery-hatch";

function levelStyle(level: number): CSSProperties {
  const spec = HEAT_LEVELS[level]!;
  return { "--heat-mix": `${spec.mix}%`, "--heat-fg": `var(--${spec.fg})` } as CSSProperties;
}

export function HeatmapLegend({ threshold }: { threshold: number }) {
  return (
    <div className="heat-legend" aria-label="图例">
      <span className="heat-legend-scale">
        低
        {HEAT_LEVELS.map((spec, index) => (
          <i key={spec.min} className="heat-swatch" style={levelStyle(index)} aria-hidden="true" />
        ))}
        高
      </span>
      <span className="heat-legend-item">
        <svg className="heat-swatch heat-swatch-empty" aria-hidden="true">
          <rect width="100%" height="100%" fill={`url(#${HATCH_ID})`} />
        </svg>
        {NO_DATA_TEXT}
      </span>
      <span className="heat-legend-item">
        <i className="heat-swatch heat-swatch-weak" style={levelStyle(0)} aria-hidden="true" />
        带环：低于 {rateText(threshold, 0)}，需要教师关注
      </span>
    </div>
  );
}

export function Heatmap({ mastery }: { mastery: SchoolMastery }) {
  const threshold = mastery.weakThreshold ?? DEFAULT_WEAK_THRESHOLD;
  const { tags, rows } = mastery;
  const columns = `minmax(120px, 160px) repeat(${Math.max(tags.length, 1)}, minmax(76px, 1fr))`;

  return (
    <div className="heat-shell">
      <svg width="0" height="0" className="heat-defs" aria-hidden="true" focusable="false">
        <defs>
          <pattern id={HATCH_ID} patternUnits="userSpaceOnUse" width="7" height="7" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="7" stroke="currentColor" strokeWidth="1.5" />
          </pattern>
        </defs>
      </svg>
      <HeatmapLegend threshold={threshold} />
      <div className="heat-scroll">
        <div className="heat-grid" role="table" aria-label="班级与知识点掌握热力图" style={{ gridTemplateColumns: columns }}>
          <div className="heat-row" role="row">
            <div className="heat-corner" role="columnheader">
              班级 \ 知识点
            </div>
            {tags.map((tag) => (
              <div key={tag} className="heat-colhead" role="columnheader" title={tag}>
                {tag}
              </div>
            ))}
          </div>
          {rows.map((row) => (
            <div key={row.classId} className="heat-row" role="row" data-heat-row={row.classId}>
              <div className="heat-rowhead" role="rowheader" title={row.name}>
                {row.name}
              </div>
              {alignRow(tags, row.cells).map((cell) => {
                const info = heatCellInfo(row.name, cell, threshold);
                if (info.kind === "empty") {
                  return (
                    <div
                      key={cell.tag}
                      className="heat-cell heat-cell-empty"
                      role="cell"
                      data-heat="empty"
                      title={info.title}
                      aria-label={info.title}
                    >
                      <svg aria-hidden="true">
                        <rect width="100%" height="100%" fill={`url(#${HATCH_ID})`} />
                      </svg>
                    </div>
                  );
                }
                return (
                  <div
                    key={cell.tag}
                    className={info.weak ? "heat-cell is-weak" : "heat-cell"}
                    role="cell"
                    data-heat={`L${info.level}`}
                    data-weak={info.weak ? "true" : undefined}
                    style={levelStyle(info.level ?? 0)}
                    title={info.title}
                    aria-label={info.title}
                  >
                    {info.label}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
