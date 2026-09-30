/**
 * `/` 概览：同一个文件按使用者类型切换——运营看平台规模（租户 / 用户计数），校管看本校概览（Wave C 填充）。
 * 运营版暂不含本月成本与系统健康（对应聚合接口由账单 / 健康页各自消费）。
 */
import { Link } from "react-router";
import { LayoutDashboard } from "lucide-react";

import { usePlatformTenants, usePlatformUsers } from "@jianti/api-client";
import { PageHeader } from "@jianti/ui";

import { AdminPlaceholder } from "../../AdminPlaceholder";
import { useAudience } from "../../audience";
import "./overview.css";

interface CountQuery {
  isPending: boolean;
  isError: boolean;
  data?: { pagination: { total: number } };
}

function Metric({ label, query, to, hint }: { label: string; query: CountQuery; to: string; hint?: string }) {
  const value = query.isError ? "读取失败" : query.isPending || !query.data ? "—" : String(query.data.pagination.total);
  return (
    <Link className="overview-metric" to={to}>
      <span className="overview-metric-label">{label}</span>
      <b className="overview-metric-value" aria-live="polite">
        {value}
      </b>
      {hint ? <small>{hint}</small> : null}
    </Link>
  );
}

function OpsOverview() {
  // 只要总数：pageSize=1，读 `pagination.total`。已删除的租户默认不计入。
  const all = usePlatformTenants({ page: 1, pageSize: 1 });
  const active = usePlatformTenants({ page: 1, pageSize: 1, status: "active" });
  const disabled = usePlatformTenants({ page: 1, pageSize: 1, status: "disabled" });
  const users = usePlatformUsers({ page: 1, pageSize: 1 });
  return (
    <div className="overview-page">
      <PageHeader title="平台概览" icon={<LayoutDashboard size={20} aria-hidden="true" />} summary="租户与用户的当前规模" />
      <div className="overview-metrics">
        <Metric label="租户总数" query={all} to="/tenants" hint="不含已删除" />
        <Metric label="启用中" query={active} to="/tenants" />
        <Metric label="已停用" query={disabled} to="/tenants" hint="用户无法登录，数据保留" />
        <Metric label="用户总数" query={users} to="/users" hint="含业务池与运营池" />
      </div>
    </div>
  );
}

/** 校管概览占位：Wave C（C4 报表）在这里落地，接口是 `/school/*`，与运营版互不共享数据钩子。 */
function SchoolOverview() {
  return <AdminPlaceholder path="/" />;
}

export default function OverviewPage() {
  const audience = useAudience();
  if (audience === "ops") return <OpsOverview />;
  if (audience === "school") return <SchoolOverview />;
  return null;
}
