/**
 * `/` 概览：同一个文件按使用者类型切换——运营看平台规模（租户 / 用户计数）与「需要运营处理」清单，校管看本校概览（`SchoolOverview.tsx`）。
 * 运营版的清单只放真正要人处理的事（红圈规则见 `opsOverviewModel.ts`）；本月成本仍在账单页、健康详情在健康页。
 */
import { Link } from "react-router";
import { LayoutDashboard } from "lucide-react";

import { usePlatformHealth, usePlatformQuotas, usePlatformTenants, usePlatformUsers, useSchoolQuestionPool } from "@jianti/api-client";
import { CountUp, PageHeader, StatusMark } from "@jianti/ui";

import { useAudience } from "../../audience";
import { isBlockingNow } from "../quotas/quotaLogic";
import { attentionItems } from "./opsOverviewModel";
import { SchoolOverview } from "./SchoolOverview";
import "./overview.css";
import "./overviewOps.css";

interface CountQuery {
  isPending: boolean;
  isError: boolean;
  data?: { pagination: { total: number } };
}

function Metric({ label, query, to, hint }: { label: string; query: CountQuery; to: string; hint?: string }) {
  const value = query.isError ? "读取失败" : query.isPending || !query.data ? "—" : null;
  return (
    <Link className="overview-metric" to={to}>
      <span className="overview-metric-label">{label}</span>
      <b className="overview-metric-value" aria-live="polite">
        {value ?? <CountUp value={query.data?.pagination.total ?? 0} />}
      </b>
      {hint ? <small>{hint}</small> : null}
    </Link>
  );
}

function AttentionPanel() {
  const health = usePlatformHealth();
  // 配额只读第一页（接口上限 100 条）：够发现「有没有」；超过一页时数字标为下限。
  const quotas = usePlatformQuotas({ page: 1, pageSize: 100 });
  const pool = useSchoolQuestionPool({ page: 1, pageSize: 1, adopted: false });

  const blocking = (quotas.data?.items ?? []).filter(isBlockingNow).length;
  const items = attentionItems({
    health: health.data?.status,
    healthFailed: health.isError,
    blockingTenants: blocking,
    blockingIsLowerBound: (quotas.data?.pagination.pageCount ?? 1) > 1,
    pendingAdoption: pool.data?.pagination.total ?? 0,
  });
  const loading = health.isPending || quotas.isPending || pool.isPending;

  return (
    <section className="overview-panel" aria-label="需要运营处理" data-attention-panel>
      <h2>需要运营处理</h2>
      {items.length === 0 ? (
        loading ? (
          <p className="muted">正在检查…</p>
        ) : (
          <p className="overview-clear" data-attention-clear>
            <StatusMark kind="done" label="没有待处理事项" size={16} /> 目前没有需要处理的事项。
          </p>
        )
      ) : (
        <ul className="overview-attention">
          {items.map((item) => (
            <li key={item.key} data-attention-item={item.key} data-attention-kind={item.kind}>
              <StatusMark kind={item.kind} label={item.kind === "attention" ? "需要处理" : "提示"} size={16} />
              <span className="overview-attention-text">
                <b>{item.title}</b>
                <small>{item.detail}</small>
              </span>
              <Link className="btn btn-small" to={item.to}>
                {item.cta}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function OpsOverview() {
  // 只要总数：pageSize=1，读 `pagination.total`。已删除的租户默认不计入。
  const all = usePlatformTenants({ page: 1, pageSize: 1 });
  const active = usePlatformTenants({ page: 1, pageSize: 1, status: "active" });
  const disabled = usePlatformTenants({ page: 1, pageSize: 1, status: "disabled" });
  const users = usePlatformUsers({ page: 1, pageSize: 1 });
  return (
    <div className="page-shell overview-page" data-overview-audience="ops">
      <PageHeader title="平台概览" icon={<LayoutDashboard size={20} aria-hidden="true" />} summary="租户与用户的当前规模，以及需要你处理的事" />
      <div className="overview-metrics">
        <Metric label="租户总数" query={all} to="/tenants" hint="不含已删除" />
        <Metric label="启用中" query={active} to="/tenants" />
        <Metric label="已停用" query={disabled} to="/tenants" hint="用户无法登录，数据保留" />
        <Metric label="用户总数" query={users} to="/users" hint="含业务池与运营池" />
      </div>
      <AttentionPanel />
    </div>
  );
}

export default function OverviewPage() {
  const audience = useAudience();
  if (audience === "ops") return <OpsOverview />;
  if (audience === "school") return <SchoolOverview />;
  return null;
}
