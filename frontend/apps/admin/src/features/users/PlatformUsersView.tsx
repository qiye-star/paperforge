/**
 * 运营视角的全平台用户管理：DataTable + q / 租户 / 认证池 / 状态过滤 + 停用（确认）/ 启用。
 * 停用 / 启用响应里 `casdoorSynced: false` 表示本库已改、账号服务侧同步失败——用琥珀提示条，不当成失败。
 */
import { useState, type FormEvent } from "react";
import { Search, Users } from "lucide-react";

import {
  useDisablePlatformUser,
  useEnablePlatformUser,
  usePlatformTenants,
  usePlatformUsers,
  useUpdatePlatformUser,
  type PlatformUser,
} from "@jianti/api-client";
import { ConfirmDialog, DataTable, PageHeader, Pager, SegmentedControl, Select, useToast, type DataTableColumn, type SelectOption } from "@jianti/ui";

import { EditUserDialog } from "./EditUserDialog";
import { describeUserError } from "./errorMessages";
import { PlatformResetPasswordFlow, type ResetPasswordTarget } from "./PlatformResetPasswordFlow";
import { EMPTY_USER_FILTERS, formatDate, membershipRoleLabel, poolLabel, usersQuery, type PoolFilter, type UserFilters, type UserStatusFilter } from "./usersModel";
import "./users.css";

const STATUS_OPTIONS = [
  { value: "" as const, label: "全部" },
  { value: "active" as const, label: "正常" },
  { value: "disabled" as const, label: "已停用" },
];
const POOL_OPTIONS = [
  { value: "" as const, label: "全部账号池" },
  { value: "biz" as const, label: "业务池" },
  { value: "ops" as const, label: "运营池" },
];

export function PlatformUsersView() {
  const toast = useToast();
  const [filters, setFilters] = useState<UserFilters>(EMPTY_USER_FILTERS);
  const [searchText, setSearchText] = useState("");
  const [page, setPage] = useState(1);
  const [confirming, setConfirming] = useState<PlatformUser | null>(null);
  const [resetTarget, setResetTarget] = useState<ResetPasswordTarget | null>(null);
  const [editing, setEditing] = useState<PlatformUser | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);

  const query = usePlatformUsers(usersQuery(filters, page));
  // 租户下拉：取前 100 个未删除的租户（接口上限）。
  const tenants = usePlatformTenants({ page: 1, pageSize: 100, includeDeleted: false });
  const disable = useDisablePlatformUser();
  const enable = useEnablePlatformUser();
  const updateUser = useUpdatePlatformUser();
  const busy = disable.isPending || enable.isPending;

  const tenantOptions: SelectOption[] = [
    { value: "", label: "全部租户" },
    ...(tenants.data?.items ?? []).map((tenant) => ({ value: tenant.id, label: tenant.name })),
  ];

  const rows = query.data?.items ?? [];
  const pagination = query.data?.pagination;

  function update(patch: Partial<UserFilters>) {
    setFilters((current) => ({ ...current, ...patch }));
    setPage(1);
  }

  function submitSearch(event: FormEvent) {
    event.preventDefault();
    update({ q: searchText.trim() });
  }

  async function change(user: PlatformUser, mode: "disable" | "enable") {
    setError(null);
    setSyncNotice(null);
    try {
      const result = await (mode === "disable" ? disable : enable).mutateAsync(user.id);
      toast({ kind: "done", text: `${mode === "disable" ? "已停用" : "已启用"}「${user.displayName}」` });
      if (!result.casdoorSynced) {
        setSyncNotice(
          `「${user.displayName}」在本平台已${mode === "disable" ? "停用" : "启用"}，但账号服务里的状态没有同步成功。` +
            (mode === "disable" ? "平台会在他的下一次请求时拒绝访问；" : "") +
            "如需立即生效，请稍后重试或在账号服务里手动处理。",
        );
      }
    } catch (err) {
      setError(describeUserError(err));
    }
  }

  const columns: DataTableColumn<PlatformUser>[] = [
    {
      key: "user",
      header: "用户",
      render: (row) => (
        <span className="user-cell">
          <b>{row.displayName}</b>
          <small>{row.email ?? "未填写邮箱"}</small>
        </span>
      ),
    },
    {
      key: "pool",
      header: "账号池",
      nowrap: true,
      render: (row) => <span className={`pill ${row.pool === "ops" ? "dark" : "gray"}`}>{poolLabel(row.pool)}</span>,
    },
    {
      key: "memberships",
      header: "所属租户",
      render: (row) =>
        row.memberships.length === 0 ? (
          <span className="muted">—</span>
        ) : (
          <ul className="user-memberships">
            {row.memberships.map((membership) => (
              <li key={membership.tenantId} className={membership.status === "active" ? undefined : "is-inactive"}>
                {membership.tenantName}
                <small>
                  {membershipRoleLabel(membership.role)}
                  {membership.status === "active" ? "" : membership.status === "invited" ? " · 待接受邀请" : " · 已停用"}
                </small>
              </li>
            ))}
          </ul>
        ),
    },
    {
      key: "status",
      header: "状态",
      nowrap: true,
      render: (row) =>
        row.status === "disabled" ? <span className="pill orange">已停用</span> : <span className="pill green">正常</span>,
    },
    { key: "created", header: "创建时间", nowrap: true, render: (row) => formatDate(row.createdAt) },
    {
      key: "actions",
      header: "操作",
      align: "end",
      nowrap: true,
      render: (row) => (
        <span className="user-actions">
          <button
            type="button"
            className="btn btn-small"
            data-edit-user={row.id}
            aria-label={`编辑「${row.displayName}」的资料`}
            onClick={() => setEditing(row)}
          >
            编辑
          </button>
          <button
            type="button"
            className="btn btn-small"
            data-reset-password={row.id}
            aria-label={`重置「${row.displayName}」的密码`}
            onClick={() => setResetTarget({ id: row.id, displayName: row.displayName })}
          >
            重置密码
          </button>
          {row.status === "disabled" ? (
            <button type="button" className="btn btn-small" disabled={busy} onClick={() => void change(row, "enable")}>
              启用
            </button>
          ) : (
            <button type="button" className="btn btn-small" disabled={busy} onClick={() => setConfirming(row)}>
              停用
            </button>
          )}
        </span>
      ),
    },
  ];

  return (
    <div className="page-shell users-page">
      <PageHeader
        title="用户管理"
        icon={<Users size={20} aria-hidden="true" />}
        summary={pagination ? `共 ${pagination.total} 位用户` : undefined}
      />

      <div className="users-filters" role="search">
        <form className="users-search" onSubmit={submitSearch}>
          <Search size={14} aria-hidden="true" />
          <input aria-label="搜索用户" placeholder="姓名或邮箱" value={searchText} onChange={(event) => setSearchText(event.target.value)} />
          <button type="submit" className="btn btn-small">
            搜索
          </button>
        </form>
        <Select variant="sm" ariaLabel="按租户筛选" value={filters.tenantId} options={tenantOptions} searchable="搜索租户" onChange={(value) => update({ tenantId: value })} />
        <Select variant="sm" ariaLabel="按账号池筛选" value={filters.pool} options={POOL_OPTIONS} onChange={(value: PoolFilter) => update({ pool: value })} />
        <SegmentedControl
          id="users-status"
          ariaLabel="按状态筛选"
          value={filters.status}
          onChange={(value: UserStatusFilter) => update({ status: value })}
          options={STATUS_OPTIONS}
        />
      </div>

      {syncNotice ? (
        <p className="users-banner" role="status" data-sync-notice>
          {syncNotice}
        </p>
      ) : null}
      {error ? (
        <p className="users-banner" role="alert">
          {error}
        </p>
      ) : null}

      {query.isError ? (
        <div className="users-banner" role="alert">
          <span>用户列表读取失败，请检查网络后重试。</span>
          <button type="button" className="btn btn-small" onClick={() => void query.refetch()}>
            重试
          </button>
        </div>
      ) : (
        <>
          <DataTable
            label="用户列表"
            columns={columns}
            rows={rows}
            rowKey={(row) => row.id}
            loading={query.isPending}
            loadingLabel="正在读取用户…"
            stale={query.isPlaceholderData}
            minWidth="760px"
            empty={{ title: "没有符合条件的用户", description: "调整筛选条件后再试。" }}
          />
          {pagination && pagination.pageCount > 1 ? (
            <Pager page={page} pageCount={pagination.pageCount} disabled={query.isPlaceholderData} onPageChange={setPage} label="用户分页" />
          ) : null}
        </>
      )}

      <PlatformResetPasswordFlow target={resetTarget} onClose={() => setResetTarget(null)} />

      <EditUserDialog
        user={editing}
        save={(userId, body) => updateUser.mutateAsync({ userId, body })}
        onSaved={(user) => toast({ kind: "done", text: `已保存「${user.displayName}」的资料` })}
        onClose={() => setEditing(null)}
      />

      <ConfirmDialog
        open={confirming !== null}
        title="停用用户"
        message={confirming ? `停用「${confirming.displayName}」后，他的下一次请求就会被拒绝，无法继续使用。数据保留，可以随时重新启用。` : undefined}
        confirmLabel="停用"
        pending={disable.isPending}
        onCancel={() => setConfirming(null)}
        onConfirm={() => {
          const user = confirming;
          if (!user) return;
          void change(user, "disable").then(() => setConfirming(null));
        }}
      />
    </div>
  );
}
