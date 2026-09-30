import { useEffect, useState } from "react";
import { Gauge, Info, Pencil, Plus, Trash2 } from "lucide-react";

import { useDeleteTenantQuota, usePlatformQuotas, type PlatformQuota } from "@jianti/api-client";
import { DataTable, PageHeader, Pager, StatusMark, useConfirm, useToast, type DataTableColumn } from "@jianti/ui";

import { QueryErrorBar } from "../billing/billingQueryError";
import { beijingDateTimeLabel } from "../billing/format";
import { QuotaMeter } from "./QuotaMeter";
import { QuotaSheet, type QuotaSheetTarget } from "./QuotaSheet";
import {
  hasNotice,
  isBlockingNow,
  metricBreach,
  ON_EXCEED_LABELS,
  PERIOD_LABELS,
  QUOTA_METRICS,
  quotaDeleteErrorMessage,
  quotaLevel,
} from "./quotaLogic";
import "./quotas.css";

const PAGE_SIZE = 30;

export const BLOCKING_HINT_TEXT =
  "超额行为选「阻断」时，该租户的用户再发起识题、变式等调用会收到 quota_exceeded 错误，界面提示「额度已用尽，请联系学校管理员或平台运营」；选「仅告警」只提醒、不影响调用。只有使用平台提供的模型才占额度，租户自带 Key 不计入。";

function TenantCell({ quota }: { quota: PlatformQuota }) {
  const blocking = isBlockingNow(quota);
  const notice = hasNotice(quota);
  return (
    <div className="quota-tenant">
      <strong>{quota.tenantName}</strong>
      <span className="quota-tenant-marks">
        {quota.tenantStatus !== "active" ? <span className="pill gray">已停用</span> : null}
        {blocking ? (
          <span className="quota-blocking" data-quota-blocking="">
            <StatusMark kind="attention" size={16} label="需要运营处理" />
            需要运营处理
          </span>
        ) : notice ? (
          <span className="pill orange" data-quota-notice="">
            {quota.breaches.length > 0 ? "已超额（仅告警）" : "接近上限"}
          </span>
        ) : null}
      </span>
    </div>
  );
}

function meterColumn(metric: (typeof QUOTA_METRICS)[number]): DataTableColumn<PlatformQuota> {
  return {
    key: metric.limit,
    header: metric.label,
    render: (quota) => {
      const limit = quota.limits[metric.limit];
      const used = quota.used[metric.used];
      const breach = metricBreach(quota.breaches, metric);
      return (
        <QuotaMeter
          label={metric.label}
          used={used}
          limit={limit}
          level={quotaLevel(used, limit, breach !== undefined)}
          blocking={breach?.blocking === true && quota.onExceed === "block"}
          unit={metric.unit}
        />
      );
    },
  };
}

/** 运营视角：全租户配额表 + 编辑面板。 */
export function OpsQuotas() {
  const [searchText, setSearchText] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const [target, setTarget] = useState<QuotaSheetTarget | null>(null);
  const confirm = useConfirm();
  const toast = useToast();
  const remove = useDeleteTenantQuota();

  useEffect(() => {
    const timer = setTimeout(() => {
      setQ(searchText.trim());
      setPage(1);
    }, 250);
    return () => clearTimeout(timer);
  }, [searchText]);

  const quotas = usePlatformQuotas({ page, pageSize: PAGE_SIZE, q: q || undefined });
  const items = quotas.data?.items ?? [];
  const pagination = quotas.data?.pagination;
  const blockingCount = items.filter(isBlockingNow).length;

  async function askDelete(quota: PlatformQuota) {
    const ok = await confirm({
      title: "删除配额",
      message: `删除「${quota.tenantName}」的${PERIOD_LABELS[quota.period]}配额后，该租户不再受这个周期的额度限制。`,
      confirmLabel: "删除",
      tone: "danger",
    });
    if (!ok) return;
    remove.mutate(
      { tenantId: quota.tenantId, period: quota.period },
      {
        onSuccess: () => toast({ kind: "done", text: `已删除「${quota.tenantName}」的${PERIOD_LABELS[quota.period]}配额` }),
        onError: (error) => toast({ kind: "attention", text: quotaDeleteErrorMessage(error) }),
      },
    );
  }

  const columns: ReadonlyArray<DataTableColumn<PlatformQuota>> = [
    { key: "tenant", header: "租户", render: (quota) => <TenantCell quota={quota} /> },
    {
      key: "period",
      header: "周期",
      render: (quota) => (
        <div className="quota-period-cell">
          <span>{PERIOD_LABELS[quota.period]}</span>
          <small>{beijingDateTimeLabel(quota.resetAt)} 重置</small>
        </div>
      ),
    },
    ...QUOTA_METRICS.map(meterColumn),
    {
      key: "onExceed",
      header: "超额行为",
      render: (quota) => (
        <span className={`pill ${quota.onExceed === "block" ? "dark" : "gray"}`}>{ON_EXCEED_LABELS[quota.onExceed]}</span>
      ),
    },
    {
      key: "actions",
      header: <span className="quota-visually-hidden">操作</span>,
      align: "end",
      nowrap: true,
      render: (quota) => (
        <div className="quota-actions">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label={`编辑${quota.tenantName}的${PERIOD_LABELS[quota.period]}配额`}
            onClick={() => setTarget({ mode: "edit", quota })}
          >
            <Pencil size={14} /> 编辑
          </button>
          <button
            type="button"
            className="btn btn-danger-soft btn-sm"
            aria-label={`删除${quota.tenantName}的${PERIOD_LABELS[quota.period]}配额`}
            disabled={remove.isPending}
            onClick={() => void askDelete(quota)}
          >
            <Trash2 size={14} /> 删除
          </button>
        </div>
      ),
    },
  ];

  return (
    <div className="page-shell quotas-page" data-quotas-audience="ops">
      <PageHeader
        title="配额"
        icon={<Gauge />}
        summary={
          blockingCount > 0 ? (
            <span className="quota-summary-blocking">
              <StatusMark kind="attention" size={16} label="需要运营处理" />
              本页有 {blockingCount} 条配额正在阻断，需要运营处理
            </span>
          ) : (
            <span>按租户、周期设置平台模型额度；已用量随调用实时累计。</span>
          )
        }
        actions={
          <button type="button" className="btn btn-primary" onClick={() => setTarget({ mode: "new" })}>
            <Plus size={15} /> 新增配额
          </button>
        }
      />

      <p className="quota-explain" data-quota-explain="">
        <Info size={15} aria-hidden="true" />
        <span>{BLOCKING_HINT_TEXT}</span>
      </p>

      <section className="card quota-section" aria-label="租户配额列表">
        <div className="quota-toolbar">
          <input
            className="input"
            type="search"
            aria-label="搜索租户"
            placeholder="搜索租户名称"
            value={searchText}
            onChange={(event) => setSearchText(event.target.value)}
          />
        </div>
        {quotas.isError ? (
          <QueryErrorBar error={quotas.error} what="租户配额" onRetry={() => void quotas.refetch()} />
        ) : (
          <>
            <DataTable
              label="租户配额"
              columns={columns}
              rows={items}
              rowKey={(quota) => `${quota.tenantId}:${quota.period}`}
              loading={quotas.isPending}
              loadingLabel="正在读取配额…"
              stale={quotas.isPlaceholderData}
              minWidth="1080px"
              empty={{
                title: q ? "没有符合条件的配额" : "还没有设置任何配额",
                description: q ? undefined : "没有配额的租户不受额度限制。点「新增配额」为租户设置。",
              }}
            />
            {pagination && pagination.pageCount > 1 ? (
              <Pager page={page} pageCount={pagination.pageCount} onPageChange={setPage} disabled={quotas.isPlaceholderData} label="配额分页" />
            ) : null}
          </>
        )}
      </section>

      <QuotaSheet target={target} onClose={() => setTarget(null)} />
    </div>
  );
}
