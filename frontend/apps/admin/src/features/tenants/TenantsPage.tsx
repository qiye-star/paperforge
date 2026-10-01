/**
 * 租户管理（docs/rebuild/14 §2.1，仅运营）：列表 + 过滤 + 创建向导 + 详情抽屉 + 停用 / 启用 / 软删除 / 恢复。
 * 已停用是琥珀、已删除是灰，都不用红（红只表示「需要人处理」）。
 */
import { useMemo, useState, type FormEvent, type ReactNode } from "react";
import { Building2, Plus, Search } from "lucide-react";

import {
  ApiError,
  useCreatePlatformTenant,
  useDisablePlatformTenant,
  useEnablePlatformTenant,
  usePlatformTenants,
  useRestorePlatformTenant,
  useSoftDeletePlatformTenant,
  useUpdatePlatformTenant,
  type PlatformTenant,
} from "@jianti/api-client";
import { Checkbox, ConfirmDialog, DataTable, PageHeader, Pager, SegmentedControl, Select, useToast, type DataTableColumn } from "@jianti/ui";

import { CreateTenantDialog } from "./CreateTenantDialog";
import { describeTenantError } from "./errorMessages";
import { SoftDeleteDialog } from "./SoftDeleteDialog";
import { TenantDetailSheet } from "./TenantDetailSheet";
import {
  canRestore,
  EMPTY_FILTERS,
  formatMonthCost,
  formatDate,
  kindLabel,
  RESTORE_WINDOW_DAYS,
  statusView,
  tenantsQuery,
  type TenantFilters,
  type TenantKindFilter,
  type TenantStatusFilter,
} from "./tenantsModel";
import "./tenants.css";

const STATUS_OPTIONS = [
  { value: "" as const, label: "全部" },
  { value: "active" as const, label: "启用中" },
  { value: "disabled" as const, label: "已停用" },
];
const KIND_OPTIONS = [
  { value: "" as const, label: "全部类型" },
  { value: "school" as const, label: "学校" },
  { value: "personal" as const, label: "个人" },
];

function Dim({ deleted, children }: { deleted: boolean; children: ReactNode }) {
  return <span className={deleted ? "tenant-cell is-deleted" : "tenant-cell"}>{children}</span>;
}

export default function TenantsPage() {
  const toast = useToast();
  const [filters, setFilters] = useState<TenantFilters>(EMPTY_FILTERS);
  const [searchText, setSearchText] = useState("");
  const [page, setPage] = useState(1);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [confirmDisable, setConfirmDisable] = useState<PlatformTenant | null>(null);
  const [deleting, setDeleting] = useState<PlatformTenant | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [kindChange, setKindChange] = useState<{ tenant: PlatformTenant; kind: "school" | "personal" } | null>(null);

  const query = usePlatformTenants(tenantsQuery(filters, page));
  const createTenant = useCreatePlatformTenant();
  const disable = useDisablePlatformTenant();
  const enable = useEnablePlatformTenant();
  const softDelete = useSoftDeletePlatformTenant();
  const restore = useRestorePlatformTenant();
  const updateTenant = useUpdatePlatformTenant();

  const rows = useMemo(() => query.data?.items ?? [], [query.data]);
  const pagination = query.data?.pagination;
  const selected = useMemo(() => rows.find((row) => row.id === selectedId) ?? null, [rows, selectedId]);
  const busy = disable.isPending || enable.isPending || restore.isPending || softDelete.isPending || updateTenant.isPending;

  // 回执里有一次性初始密码：对话框一关就把 mutation 清掉，不让它留在 mutation 缓存里（`gcTime: 0` 只在
  // observer 卸载后才生效，而这个 observer 挂在整页上）。
  const resetCreate = createTenant.reset;
  function closeCreate() {
    setCreating(false);
    resetCreate();
  }

  function update(patch: Partial<TenantFilters>) {
    setFilters((current) => ({ ...current, ...patch }));
    setPage(1);
  }

  function submitSearch(event: FormEvent) {
    event.preventDefault();
    update({ q: searchText.trim() });
  }

  async function run(action: () => Promise<unknown>, done: string): Promise<boolean> {
    setActionError(null);
    try {
      await action();
      toast({ kind: "done", text: done });
      return true;
    } catch (err) {
      setActionError(describeTenantError(err));
      return false;
    }
  }

  const columns: DataTableColumn<PlatformTenant>[] = [
    {
      key: "name",
      header: "租户",
      render: (row) => (
        <Dim deleted={Boolean(row.deletedAt)}>
          <b className="tenant-name">{row.name}</b>
          <small>{kindLabel(row.kind)}</small>
        </Dim>
      ),
    },
    {
      key: "status",
      header: "状态",
      nowrap: true,
      render: (row) => {
        const view = statusView(row);
        return <span className={`pill ${view.tone}`}>{view.label}</span>;
      },
    },
    { key: "users", header: "用户", align: "numeric", render: (row) => <Dim deleted={Boolean(row.deletedAt)}>{row.userCount}</Dim> },
    { key: "questions", header: "题目", align: "numeric", render: (row) => <Dim deleted={Boolean(row.deletedAt)}>{row.questionCount}</Dim> },
    { key: "papers", header: "试卷", align: "numeric", render: (row) => <Dim deleted={Boolean(row.deletedAt)}>{row.paperCount}</Dim> },
    { key: "cost", header: "本月成本", align: "numeric", render: (row) => <Dim deleted={Boolean(row.deletedAt)}>{formatMonthCost(row.monthUsageCostCny)}</Dim> },
    { key: "created", header: "创建时间", nowrap: true, render: (row) => <Dim deleted={Boolean(row.deletedAt)}>{formatDate(row.createdAt)}</Dim> },
    {
      key: "actions",
      header: "操作",
      align: "end",
      nowrap: true,
      render: (row) =>
        row.deletedAt ? (
          canRestore(row) ? (
            <button
              type="button"
              className="btn btn-small"
              disabled={busy}
              onClick={(event) => {
                event.stopPropagation();
                void run(() => restore.mutateAsync(row.id), `已恢复「${row.name}」`);
              }}
            >
              恢复
            </button>
          ) : (
            <span className="muted tenant-expired">已过恢复期</span>
          )
        ) : null,
    },
  ];

  const summary = pagination ? `共 ${pagination.total} 个租户` : undefined;
  const loadError = query.isError ? (query.error instanceof ApiError ? describeTenantError(query.error) : "租户列表读取失败，请检查网络后重试。") : null;

  return (
    <div className="page-shell tenants-page">
      <PageHeader
        title="租户管理"
        icon={<Building2 size={20} aria-hidden="true" />}
        summary={summary}
        actions={
          <button type="button" className="btn btn-primary" onClick={() => setCreating(true)}>
            <Plus size={14} aria-hidden="true" /> 创建租户
          </button>
        }
      />

      <div className="tenants-filters" role="search">
        <form className="tenants-search" onSubmit={submitSearch}>
          <Search size={14} aria-hidden="true" />
          <input
            aria-label="搜索租户名称"
            placeholder="搜索租户名称"
            value={searchText}
            onChange={(event) => setSearchText(event.target.value)}
          />
          <button type="submit" className="btn btn-small">
            搜索
          </button>
        </form>
        <SegmentedControl
          id="tenants-status"
          ariaLabel="按状态筛选"
          value={filters.status}
          onChange={(value: TenantStatusFilter) => update({ status: value })}
          options={STATUS_OPTIONS}
        />
        <Select
          variant="sm"
          ariaLabel="按类型筛选"
          value={filters.kind}
          options={KIND_OPTIONS}
          onChange={(value: TenantKindFilter) => update({ kind: value })}
        />
        <Checkbox
          checked={filters.includeDeleted}
          onChange={(next) => update({ includeDeleted: next })}
          ariaLabel="显示已删除的租户"
          label="显示已删除"
        />
      </div>

      {actionError ? (
        <p className="tenants-banner error" role="alert">
          {actionError}
        </p>
      ) : null}

      {loadError ? (
        <div className="tenants-banner error" role="alert">
          <span>{loadError}</span>
          <button type="button" className="btn btn-small" onClick={() => void query.refetch()}>
            重试
          </button>
        </div>
      ) : (
        <>
          <DataTable
            label="租户列表"
            columns={columns}
            rows={rows}
            rowKey={(row) => row.id}
            loading={query.isPending}
            loadingLabel="正在读取租户…"
            stale={query.isPlaceholderData}
            minWidth="760px"
            onRowClick={(row) => setSelectedId(row.id)}
            empty={{
              title: "没有符合条件的租户",
              description: "调整筛选条件，或创建第一个租户。",
            }}
          />
          {pagination && pagination.pageCount > 1 ? (
            <Pager page={page} pageCount={pagination.pageCount} disabled={query.isPlaceholderData} onPageChange={setPage} label="租户分页" />
          ) : null}
        </>
      )}

      <CreateTenantDialog open={creating} onClose={closeCreate} create={(body) => createTenant.mutateAsync(body)} />

      <TenantDetailSheet
        tenant={selected}
        onClose={() => {
          setSelectedId(null);
          setActionError(null);
        }}
        busy={busy}
        error={actionError}
        onDisable={(tenant) => setConfirmDisable(tenant)}
        onEnable={(tenant) => void run(() => enable.mutateAsync(tenant.id), `已启用「${tenant.name}」`)}
        onDelete={(tenant) => {
          setDeleteError(null);
          setDeleting(tenant);
        }}
        onRestore={(tenant) => void run(() => restore.mutateAsync(tenant.id), `已恢复「${tenant.name}」`)}
        onChangeKind={(tenant, kind) => setKindChange({ tenant, kind })}
      />

      <ConfirmDialog
        open={kindChange !== null}
        title={kindChange?.kind === "personal" ? "切换为个人模式" : "切换为学校模式"}
        message={
          kindChange
            ? kindChange.kind === "personal"
              ? `把「${kindChange.tenant.name}」切换为个人模式后，教师端不再显示班级、作业与批改入口。已有的班级、作业、成员和学生账号都保留，切回学校模式即可恢复。`
              : `把「${kindChange.tenant.name}」切换为学校模式后，教师端会出现班级、作业与批改入口，学校管理员可以邀请教师、导入学生名册。`
            : undefined
        }
        confirmLabel="确认切换"
        pending={updateTenant.isPending}
        onCancel={() => setKindChange(null)}
        onConfirm={() => {
          const change = kindChange;
          if (!change) return;
          void run(
            () => updateTenant.mutateAsync({ tenantId: change.tenant.id, body: { kind: change.kind } }),
            `已把「${change.tenant.name}」切换为${change.kind === "personal" ? "个人" : "学校"}模式`,
          ).then(() => setKindChange(null));
        }}
      />

      <ConfirmDialog
        open={confirmDisable !== null}
        title="停用租户"
        message={confirmDisable ? `停用「${confirmDisable.name}」后，该租户的全部用户将无法登录。数据会保留，可以随时重新启用。` : undefined}
        confirmLabel="停用"
        pending={disable.isPending}
        onCancel={() => setConfirmDisable(null)}
        onConfirm={() => {
          const tenant = confirmDisable;
          if (!tenant) return;
          // 成功或失败都关掉确认框：失败原因显示在页面 / 抽屉的提示条里。
          void run(() => disable.mutateAsync(tenant.id), `已停用「${tenant.name}」`).then(() => setConfirmDisable(null));
        }}
      />

      <SoftDeleteDialog
        open={deleting !== null}
        tenantName={deleting?.name ?? ""}
        pending={softDelete.isPending}
        error={deleteError}
        onCancel={() => setDeleting(null)}
        onConfirm={async (confirmName) => {
          const tenant = deleting;
          if (!tenant) return;
          setDeleteError(null);
          try {
            await softDelete.mutateAsync({ tenantId: tenant.id, confirmName });
            toast({ kind: "done", text: `已删除「${tenant.name}」，${RESTORE_WINDOW_DAYS} 天内可恢复` });
            setDeleting(null);
          } catch (err) {
            setDeleteError(describeTenantError(err));
          }
        }}
      />
    </div>
  );
}
