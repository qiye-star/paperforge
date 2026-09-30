/**
 * 系统健康（仅运营）：GET /platform/health 的总览横幅 + 检查卡片 + 队列 + 模型表。
 * 只展示后端返回的固定短语与数值；后端不返回任何主机名/连接串/密钥，这里也不拼接。
 */
import { usePlatformHealth } from "@jianti/api-client";
import type { HealthCheck, ModelHealthItem, ModelsHealthCheck, PlatformHealth } from "@jianti/api-client";
import { DataTable, EmptyState, PageHeader, SkeletonRows, StatusMark } from "@jianti/ui";
import type { DataTableColumn } from "@jianti/ui";
import { Activity, RefreshCw } from "lucide-react";

import {
  boolMetric,
  formatDuration,
  formatLatency,
  formatRelative,
  keyMetricLines,
  numberMetric,
  OVERALL_HEADLINE,
  statusStyle,
  testStatusLabel,
  workerLabel,
} from "./format";
import "./health.css";

const CARD_ORDER = [
  ["database", "数据库"],
  ["redis", "Redis"],
  ["storage", "对象存储"],
  ["queue", "任务队列"],
  ["failedJobs", "失败任务"],
  ["disk", "磁盘"],
  ["models", "模型连接"],
] as const;

type CheckName = (typeof CARD_ORDER)[number][0];

function formatClock(ms: number): string {
  if (!ms) return "—";
  return new Date(ms).toLocaleTimeString("zh-CN", { hour12: false });
}

export function CheckCard({ name, title, check }: { name: string; title: string; check: HealthCheck | undefined }) {
  // 单项缺失（后端某项检查没返回）时降级展示，不让整页崩。
  if (!check) {
    return (
      <section className="health-card tone-degraded" aria-label={title} data-check={name}>
        <header>
          <StatusMark kind="notice" label="无数据" size={16} />
          <h3>{title}</h3>
          <span className="health-status-text">无数据</span>
        </header>
        <p className="health-detail">这一项本次没有返回结果。</p>
      </section>
    );
  }
  const style = statusStyle(check.status);
  const lines = keyMetricLines(name, check.metrics ?? {});
  return (
    <section className={`health-card tone-${style.tone}`} aria-label={title} data-check={name} data-status={check.status}>
      <header>
        <StatusMark kind={style.kind} label={style.label} size={16} />
        <h3>{title}</h3>
        <span className="health-status-text">{style.label}</span>
      </header>
      {check.detail ? <p className="health-detail">{check.detail}</p> : null}
      {check.latencyMs != null ? <span className="health-latency">耗时 {formatLatency(check.latencyMs)}</span> : null}
      {lines.length ? (
        <dl className="health-metrics">
          {lines.map((line) => (
            <div key={line.label}>
              <dt>{line.label}</dt>
              <dd>{line.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
    </section>
  );
}

function QueueLane({
  title,
  prefix,
  metrics,
}: {
  title: string;
  prefix: "extraction" | "grading";
  metrics: Record<string, number | boolean | string | null>;
}) {
  const num = (key: string) => numberMetric(metrics, `${prefix}${key}`);
  const oldest = num("OldestPendingAgeSeconds");
  const rows: Array<[string, string]> = [
    ["排队中", String(num("Pending") ?? "—")],
    ["运行中", String(num("Running") ?? "—")],
    ["过期租约", String(num("StaleLeases") ?? "—")],
    ["最久排队", oldest == null ? "无排队" : formatDuration(oldest)],
    ["Worker", workerLabel(boolMetric(metrics, `${prefix}WorkerAlive`))],
  ];
  return (
    <section className="health-card" aria-label={title}>
      <header>
        <h3>{title}</h3>
      </header>
      <dl className="health-metrics">
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function QueueSection({ check }: { check: HealthCheck | undefined }) {
  const metrics = check?.metrics ?? {};
  const paused = numberMetric(metrics, "circuitPausedTenants");
  return (
    <section className="health-section" aria-label="队列">
      <div className="health-section-head">
        <h2>队列</h2>
        {paused != null ? <span className="health-latency">熔断暂停的租户：{paused} 个</span> : null}
      </div>
      {check ? (
        <div className="health-queue-grid">
          <QueueLane title="识题队列" prefix="extraction" metrics={metrics} />
          <QueueLane title="批改队列" prefix="grading" metrics={metrics} />
        </div>
      ) : (
        <EmptyState title="队列数据暂缺" description="这一项本次没有返回结果。" />
      )}
    </section>
  );
}

const MODEL_COLUMNS: ReadonlyArray<DataTableColumn<ModelHealthItem>> = [
  { key: "name", header: "名称", accessor: (row) => row.displayName },
  { key: "model", header: "模型", accessor: (row) => row.model },
  {
    key: "status",
    header: "最近测试",
    render: (row) => {
      const failed = row.lastTestStatus === "failed" || row.lastTestStatus === "error";
      return (
        <span>
          {testStatusLabel(row.lastTestStatus)}
          {failed ? "（需要处理）" : ""}
        </span>
      );
    },
  },
  { key: "at", header: "测试时间", render: (row) => formatRelative(row.lastTestedAt), nowrap: true },
  {
    key: "stale",
    header: "状态",
    render: (row) => (row.stale ? <span className="health-stale-flag">已过期，建议重新测试</span> : "有效"),
    nowrap: true,
  },
];

function ModelsSection({ check }: { check: ModelsHealthCheck | undefined }) {
  return (
    <section className="health-section" aria-label="模型连接测试">
      <h2>模型连接</h2>
      <DataTable
        columns={MODEL_COLUMNS}
        rows={check?.items ?? []}
        rowKey={(row) => row.id}
        label="平台模型最近连接测试"
        empty={{ title: "没有启用的平台模型", description: "在「模型池」添加并启用后，这里会显示最近的连接测试。" }}
        minWidth="560px"
      />
    </section>
  );
}

function HealthContent({ data }: { data: PlatformHealth }) {
  const overall = statusStyle(data.status);
  const checks = data.checks as unknown as Record<CheckName, HealthCheck | undefined>;
  return (
    <>
      <div className={`health-banner tone-${overall.tone}`} role="status" data-status={data.status}>
        <StatusMark kind={overall.kind} label={overall.label} size={20} />
        <div>
          <strong>{OVERALL_HEADLINE[data.status] ?? OVERALL_HEADLINE.degraded}</strong>
          <p>检查时间 {formatRelative(data.checkedAt)}</p>
        </div>
      </div>
      <div className="health-grid">
        {CARD_ORDER.map(([name, title]) => (
          <CheckCard key={name} name={name} title={title} check={checks[name]} />
        ))}
      </div>
      <QueueSection check={checks.queue} />
      <ModelsSection check={data.checks.models} />
    </>
  );
}

export default function HealthPage() {
  const query = usePlatformHealth();
  const { data, isPending, isError, isFetching, dataUpdatedAt } = query;
  const retry = () => void query.refetch();

  return (
    <div className="page-shell health-page">
      <PageHeader
        title="系统健康"
        icon={<Activity />}
        summary={
          data ? <span className="health-updated">最后刷新于 {formatClock(dataUpdatedAt)}（每 30 秒自动刷新）</span> : undefined
        }
        actions={
          <button type="button" className="btn" onClick={retry} disabled={isFetching}>
            <RefreshCw size={14} aria-hidden="true" /> {isFetching ? "刷新中…" : "刷新"}
          </button>
        }
      />
      {isPending ? <SkeletonRows rows={4} variant="doc" label="正在检查系统状态…" /> : null}
      {isError && !data ? (
        <EmptyState
          title="无法获取系统健康信息"
          description="健康检查接口本身没有响应，请检查网络或后端服务后重试。"
          action={
            <button type="button" className="btn btn-primary" onClick={retry}>
              重试
            </button>
          }
        />
      ) : null}
      {data ? (
        <>
          {isError ? (
            <p className="health-detail" role="alert">
              最近一次刷新失败，以下是较早的结果。
            </p>
          ) : null}
          <HealthContent data={data} />
        </>
      ) : null}
    </div>
  );
}
