/**
 * 系统健康页的纯函数：状态 → 展示映射、字节/百分比/时长/相对时间格式化。
 * 红圈（attention）只给 `down`（「需要运营处理」，09b 决策 46）；`degraded` 用琥珀（notice）；`ok` 用绿勾。
 */
import type { HealthStatus } from "@jianti/api-client";
import type { StatusKind } from "@jianti/ui";

export interface StatusStyle {
  kind: StatusKind;
  /** 状态文案；`down` 明确写「需要运营处理」。 */
  label: string;
  /** 挂在容器上的 CSS 修饰类（只用色板变量，见 health.css）。 */
  tone: "ok" | "degraded" | "down";
}

const STATUS_STYLES: Record<HealthStatus, StatusStyle> = {
  ok: { kind: "done", label: "正常", tone: "ok" },
  degraded: { kind: "notice", label: "降级", tone: "degraded" },
  down: { kind: "attention", label: "需要运营处理", tone: "down" },
};

export function statusStyle(status: HealthStatus): StatusStyle {
  // 后端将来若新增状态，按降级处理，绝不静默显示为正常，也不擅自亮红圈。
  return STATUS_STYLES[status] ?? STATUS_STYLES.degraded;
}

export const OVERALL_HEADLINE: Record<HealthStatus, string> = {
  ok: "各项检查均正常",
  degraded: "部分检查降级，建议关注",
  down: "有检查失败，需要运营处理",
};

const UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

/** 字节 → 人读：不足 1 GB 用 MB/KB，达到 1 GB 起统一以 GB（≥1024 GB 用 TB）。 */
export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "—";
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 ? 0 : value >= 100 ? 0 : 1;
  return `${value.toFixed(digits)} ${UNITS[unit]}`;
}

/** 后端给的是 0–100 的百分数（如 `freePercent: 42.5`）。 */
export function formatPercent(percent: number | null | undefined): string {
  if (percent == null || !Number.isFinite(percent)) return "—";
  return `${Number.isInteger(percent) ? percent : percent.toFixed(1)}%`;
}

/** 秒 → 「45 秒 / 12 分钟 / 3 小时 5 分 / 2 天」。 */
export function formatDuration(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return "—";
  const s = Math.floor(seconds);
  if (s < 60) return `${s} 秒`;
  const minutes = Math.floor(s / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const rest = minutes % 60;
    return rest ? `${hours} 小时 ${rest} 分` : `${hours} 小时`;
  }
  return `${Math.floor(hours / 24)} 天`;
}

/** ISO 时间 → 相对现在（「刚刚 / 5 分钟前 / 3 小时前 / 2 天前」）；无效返回「—」。 */
export function formatRelative(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return "—";
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return "—";
  const diff = Math.floor((now - time) / 1000);
  if (diff < 10) return "刚刚";
  return `${formatDuration(diff)}前`;
}

export function formatLatency(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "—";
  return `${Math.round(ms)} ms`;
}

export type MetricValue = number | boolean | string | null | undefined;

export function numberMetric(metrics: Record<string, MetricValue>, key: string): number | null {
  const value = metrics[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** 三态：true 存活 / false 无心跳 / null 未知。 */
export function boolMetric(metrics: Record<string, MetricValue>, key: string): boolean | null {
  const value = metrics[key];
  return typeof value === "boolean" ? value : null;
}

export function workerLabel(alive: boolean | null): string {
  return alive === true ? "存活" : alive === false ? "无心跳" : "未知";
}

/** 最近一次模型连接测试的状态文案（后端只给枚举原值，前端翻成中文；未知值原样显示）。 */
export function testStatusLabel(status: string | null | undefined): string {
  if (!status) return "未测试";
  if (status === "ok" || status === "success" || status === "passed") return "通过";
  if (status === "failed" || status === "error") return "失败";
  return status;
}

export interface CheckMetricLine {
  label: string;
  value: string;
}

/** 卡片上的「关键指标」行（队列与模型有专门区块，不走这里）。 */
export function keyMetricLines(name: string, metrics: Record<string, MetricValue>): CheckMetricLine[] {
  const lines: CheckMetricLine[] = [];
  if (name === "storage") {
    const buckets = numberMetric(metrics, "buckets");
    if (buckets != null) lines.push({ label: "可用存储桶", value: `${buckets} 个` });
  } else if (name === "failedJobs") {
    const extraction = numberMetric(metrics, "extractionFailed24h");
    const grading = numberMetric(metrics, "gradingFailed24h");
    if (extraction != null) lines.push({ label: "识题失败", value: `${extraction} 次` });
    if (grading != null) lines.push({ label: "批改失败", value: `${grading} 次` });
  } else if (name === "disk") {
    const free = numberMetric(metrics, "freeBytes");
    const total = numberMetric(metrics, "totalBytes");
    const percent = numberMetric(metrics, "freePercent");
    if (free != null) lines.push({ label: "剩余空间", value: formatBytes(free) });
    if (total != null) lines.push({ label: "总容量", value: formatBytes(total) });
    if (percent != null) lines.push({ label: "剩余比例", value: formatPercent(percent) });
  }
  return lines;
}
