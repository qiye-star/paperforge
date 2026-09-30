/**
 * `/audit`：同一路径两套变体——运营看全平台（可按租户过滤，`/platform/audit-logs`），校管只看本校（`/school/audit-logs`，
 * 租户由会话决定，没有租户过滤）。两套变体各自取数，互不共享钩子。`detail` 已由服务端脱敏，原样展示在可展开的详情里。
 */
import { useState } from "react";
import { ScrollText } from "lucide-react";

import {
  usePlatformAuditLogs,
  usePlatformTenants,
  useSchoolAuditLogs,
  type AuditLogItem,
} from "@jianti/api-client";
import { DataTable, PageHeader, Pager, Select, type DataTableColumn, type SelectOption } from "@jianti/ui";

import { useAudience } from "../../audience";
import {
  AUDIT_ACTION_LABELS,
  EMPTY_AUDIT_FILTERS,
  actorLabel,
  auditActionLabel,
  detailJson,
  formatDateTime,
  isUuid,
  platformAuditQuery,
  schoolAuditQuery,
  type AuditFilters,
} from "./auditModel";
import "./audit.css";

const ACTION_OPTIONS: SelectOption[] = [
  { value: "", label: "全部操作" },
  ...Object.entries(AUDIT_ACTION_LABELS).map(([value, label]) => ({ value, label })),
];

interface ListState {
  data?: { items: AuditLogItem[]; pagination: { pageCount: number; total: number } };
  isPending: boolean;
  isError: boolean;
  isPlaceholderData: boolean;
  refetch: () => unknown;
}

function AuditTable({
  variant,
  query,
  page,
  onPage,
}: {
  variant: "ops" | "school";
  query: ListState;
  page: number;
  onPage: (page: number) => void;
}) {
  const columns: DataTableColumn<AuditLogItem>[] = [
    { key: "time", header: "时间", nowrap: true, render: (row) => formatDateTime(row.createdAt) },
    ...(variant === "ops"
      ? [{ key: "tenant", header: "租户", render: (row: AuditLogItem) => row.tenantName } satisfies DataTableColumn<AuditLogItem>]
      : []),
    { key: "actor", header: "操作人", nowrap: true, render: (row) => actorLabel(row) },
    { key: "action", header: "操作", nowrap: true, render: (row) => <span title={row.action}>{auditActionLabel(row.action)}</span> },
    {
      key: "target",
      header: "对象",
      render: (row) => (
        <span className="audit-target">
          {row.targetType}
          {row.targetId ? <small>{row.targetId}</small> : null}
        </span>
      ),
    },
    {
      key: "detail",
      header: "详情",
      render: (row) =>
        Object.keys(row.detail ?? {}).length === 0 ? (
          <span className="muted">—</span>
        ) : (
          <details className="audit-detail">
            <summary>展开</summary>
            <pre>{detailJson(row.detail)}</pre>
          </details>
        ),
    },
  ];

  if (query.isError) {
    return (
      <div className="audit-banner" role="alert">
        <span>审计日志读取失败，请检查网络后重试。</span>
        <button type="button" className="btn btn-small" onClick={() => void query.refetch()}>
          重试
        </button>
      </div>
    );
  }
  const pagination = query.data?.pagination;
  return (
    <>
      <DataTable
        label="审计日志"
        columns={columns}
        rows={query.data?.items ?? []}
        rowKey={(row) => row.id}
        loading={query.isPending}
        loadingLabel="正在读取审计日志…"
        stale={query.isPlaceholderData}
        minWidth={variant === "ops" ? "860px" : "760px"}
        empty={{ title: "没有符合条件的记录", description: "调整筛选条件或时间范围后再试。" }}
      />
      {pagination && pagination.pageCount > 1 ? (
        <Pager page={page} pageCount={pagination.pageCount} disabled={query.isPlaceholderData} onPageChange={onPage} label="审计日志分页" />
      ) : null}
    </>
  );
}

function AuditFilterBar({
  filters,
  onChange,
  tenantOptions,
}: {
  filters: AuditFilters;
  onChange: (patch: Partial<AuditFilters>) => void;
  /** 只有运营变体传；校管没有租户过滤。 */
  tenantOptions?: SelectOption[];
}) {
  const actorInvalid = filters.actor.trim() !== "" && !isUuid(filters.actor);
  return (
    <div className="audit-filters" role="search">
      {tenantOptions ? (
        <Select variant="sm" ariaLabel="按租户筛选" value={filters.tenantId} options={tenantOptions} searchable="搜索租户" onChange={(value) => onChange({ tenantId: value })} />
      ) : null}
      <Select variant="sm" ariaLabel="按操作筛选" value={filters.action} options={ACTION_OPTIONS} searchable="搜索操作" onChange={(value) => onChange({ action: value })} />
      <label className="audit-date">
        <span>从</span>
        <input type="date" aria-label="开始日期" value={filters.from} max={filters.to || undefined} onChange={(event) => onChange({ from: event.target.value })} />
      </label>
      <label className="audit-date">
        <span>到</span>
        <input type="date" aria-label="结束日期" value={filters.to} min={filters.from || undefined} onChange={(event) => onChange({ to: event.target.value })} />
      </label>
      <label className="audit-actor">
        <input
          aria-label="按操作人 ID 筛选"
          placeholder="操作人 ID（完整）"
          value={filters.actor}
          aria-invalid={actorInvalid || undefined}
          onChange={(event) => onChange({ actor: event.target.value })}
        />
      </label>
      {actorInvalid ? <small className="audit-hint">操作人 ID 需为完整的 UUID，格式正确后才会生效</small> : null}
    </div>
  );
}

function useAuditFilters() {
  const [filters, setFilters] = useState<AuditFilters>(EMPTY_AUDIT_FILTERS);
  const [page, setPage] = useState(1);
  return {
    filters,
    page,
    setPage,
    update: (patch: Partial<AuditFilters>) => {
      setFilters((current) => ({ ...current, ...patch }));
      setPage(1);
    },
  };
}

function OpsAudit() {
  const { filters, page, setPage, update } = useAuditFilters();
  const query = usePlatformAuditLogs(platformAuditQuery(filters, page));
  const tenants = usePlatformTenants({ page: 1, pageSize: 100, includeDeleted: false });
  const tenantOptions: SelectOption[] = [
    { value: "", label: "全部租户" },
    ...(tenants.data?.items ?? []).map((tenant) => ({ value: tenant.id, label: tenant.name })),
  ];
  return (
    <div className="audit-page" data-audit-audience="ops">
      <PageHeader
        title="审计日志"
        icon={<ScrollText size={20} aria-hidden="true" />}
        summary={query.data ? `共 ${query.data.pagination.total} 条记录` : "全平台的关键操作记录"}
      />
      <AuditFilterBar filters={filters} onChange={update} tenantOptions={tenantOptions} />
      <AuditTable variant="ops" query={query} page={page} onPage={setPage} />
    </div>
  );
}

function SchoolAudit() {
  const { filters, page, setPage, update } = useAuditFilters();
  const query = useSchoolAuditLogs(schoolAuditQuery(filters, page));
  return (
    <div className="audit-page" data-audit-audience="school">
      <PageHeader
        title="审计日志"
        icon={<ScrollText size={20} aria-hidden="true" />}
        summary={query.data ? `本校共 ${query.data.pagination.total} 条记录` : "本校的关键操作记录"}
      />
      <AuditFilterBar filters={filters} onChange={update} />
      <AuditTable variant="school" query={query} page={page} onPage={setPage} />
    </div>
  );
}

export default function AuditPage() {
  const audience = useAudience();
  if (audience === "ops") return <OpsAudit />;
  if (audience === "school") return <SchoolAudit />;
  return null;
}
