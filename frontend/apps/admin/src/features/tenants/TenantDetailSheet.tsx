/**
 * 租户详情抽屉：规模（用户 / 题目 / 试卷）、本月平台用量成本、去配额页的链接，以及停用 / 启用 / 删除 / 恢复。
 * 纯展示 + 回调：所有写操作与确认对话框由页面持有（`TenantsPage`）。
 */
import { Link } from "react-router";

import type { PlatformTenant } from "@jianti/api-client";
import { Sheet } from "@jianti/ui";

import { canRestore, formatCost, formatDate, kindLabel, restoreDaysLeft, statusView } from "./tenantsModel";

export interface TenantDetailSheetProps {
  tenant: PlatformTenant | null;
  onClose: () => void;
  busy?: boolean;
  error?: string | null;
  onDisable: (tenant: PlatformTenant) => void;
  onEnable: (tenant: PlatformTenant) => void;
  onDelete: (tenant: PlatformTenant) => void;
  onRestore: (tenant: PlatformTenant) => void;
  now?: Date;
}

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="tenant-stat">
      <span>{label}</span>
      <b>{value}</b>
    </div>
  );
}

export function TenantDetailSheet({ tenant, onClose, busy = false, error = null, onDisable, onEnable, onDelete, onRestore, now }: TenantDetailSheetProps) {
  const view = tenant ? statusView(tenant) : null;
  const deleted = Boolean(tenant?.deletedAt);
  const left = tenant ? restoreDaysLeft(tenant.deletedAt, now) : null;
  return (
    <Sheet open={tenant !== null} onClose={onClose} width={420} minWidth={360} title={tenant?.name ?? "租户详情"} className="tenant-sheet">
      {tenant && view ? (
        <div className="tenant-detail">
          <div className="tenant-detail-head">
            <span className="muted">{kindLabel(tenant.kind)}</span>
            <span className={`pill ${view.tone}`}>{view.label}</span>
            <span className="muted">创建于 {formatDate(tenant.createdAt)}</span>
          </div>

          <div className="tenant-stats">
            <Stat label="用户" value={tenant.userCount} />
            <Stat label="题目" value={tenant.questionCount} />
            <Stat label="试卷" value={tenant.paperCount} />
            <Stat label="本月平台用量成本" value={formatCost(tenant.monthUsageCostCny)} />
          </div>

          {deleted ? (
            <p className="tenant-note">
              {canRestore(tenant, now)
                ? `已删除，还可以恢复 ${left} 天；之后数据会被永久清理。`
                : "已超过 90 天恢复期，无法恢复；数据随时可能被清理。"}
            </p>
          ) : tenant.status === "disabled" ? (
            <p className="tenant-note">已停用：该租户的全部用户无法登录，数据保留。</p>
          ) : null}

          {error ? (
            <p className="error" role="alert">
              {error}
            </p>
          ) : null}

          <div className="tenant-detail-actions">
            <Link className="btn" to={`/quotas?tenantId=${encodeURIComponent(tenant.id)}`}>
              查看配额
            </Link>
            {deleted ? (
              <button type="button" className="btn btn-primary" disabled={busy || !canRestore(tenant, now)} onClick={() => onRestore(tenant)}>
                恢复租户
              </button>
            ) : (
              <>
                {tenant.status === "disabled" ? (
                  <button type="button" className="btn" disabled={busy} onClick={() => onEnable(tenant)}>
                    启用
                  </button>
                ) : (
                  <button type="button" className="btn" disabled={busy} onClick={() => onDisable(tenant)}>
                    停用
                  </button>
                )}
                <button type="button" className="btn btn-danger-soft" disabled={busy} onClick={() => onDelete(tenant)}>
                  删除…
                </button>
              </>
            )}
          </div>
        </div>
      ) : null}
    </Sheet>
  );
}
