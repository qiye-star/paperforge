/**
 * 校管「本校概览」（docs/rebuild/14 §3.1；外观与教师端 / 学生端一致：page-shell + PageHeader + CountUp 指标卡 + 快捷入口）：作业完成率 / 平均得分率 / 作业数 / 薄弱知识点 Top + 成员数 + 配额状态 + 快捷入口。
 * 数据来自 `/school/reports/overview`、`/school/members`、`/usage/quota`，与运营版互不共享数据钩子。
 * 没有数据（接口给 `null`、或尚无作业）一律写「暂无数据」，绝不写成 0。
 */
import { Link } from "react-router";
import { ChartColumn, Gauge, LayoutDashboard, Library, School, Users } from "lucide-react";
import type { ReactNode } from "react";

import { useQuotaStatus, useSchoolMembers, useSchoolOverview, type SchoolOverview as SchoolOverviewData } from "@jianti/api-client";
import { CountUp, PageHeader } from "@jianti/ui";

import { SchoolLoadError } from "../shared/SchoolLoadError";
import { formatPercent, quotaSummary, weakTagsTop, NO_DATA } from "./schoolOverviewModel";
import "./school-overview.css";

interface CardProps {
  label: string;
  /** 文字状态（读取失败 / 暂无数据 / 「—」）或已经渲染好的数字（CountUp）。 */
  value: ReactNode;
  to?: string;
  hint?: string;
  tone?: "warn";
}

function Card({ label, value, to, hint, tone }: CardProps) {
  const body = (
    <>
      <span className="overview-metric-label">{label}</span>
      <b className={value === NO_DATA ? "overview-metric-value is-empty" : "overview-metric-value"} aria-live="polite">
        {value}
      </b>
      {hint ? <small>{hint}</small> : null}
    </>
  );
  const className = tone === "warn" ? "overview-metric is-warn" : "overview-metric";
  return to ? (
    <Link className={className} to={to}>
      {body}
    </Link>
  ) : (
    <div className={className}>{body}</div>
  );
}

type OverviewQuery = { isError: boolean; isPending: boolean; data?: SchoolOverviewData };

/** 读取中 / 失败给文字；有数据时交给 pick（数字用 CountUp，没有数据的比率仍是「暂无数据」）。 */
function overviewValue(query: OverviewQuery, pick: (data: SchoolOverviewData) => ReactNode): ReactNode {
  if (query.isError) return "读取失败";
  if (query.isPending || !query.data) return "—";
  return pick(query.data);
}

/** 0~1 的比率 → CountUp 百分比（按千分位取整做动画，终值与 `formatPercent` 一致）；null → 「暂无数据」。 */
function rateValue(rate: number | null | undefined): ReactNode {
  if (formatPercent(rate) === NO_DATA) return NO_DATA;
  return <CountUp value={Math.round((rate as number) * 1000)} format={(n) => `${(n / 10).toFixed(1)}%`} />;
}

const SHORTCUTS = [
  { to: "/users", label: "教师与学生", icon: Users },
  { to: "/classes", label: "班级与学生", icon: School },
  { to: "/reports", label: "作业报表", icon: ChartColumn },
  { to: "/school-bank", label: "校本题库", icon: Library },
  { to: "/quotas", label: "配额（查看）", icon: Gauge },
] as const;

export function SchoolOverview() {
  const overview = useSchoolOverview();
  const members = useSchoolMembers({ page: 1, pageSize: 1, status: "active" });
  const quota = useQuotaStatus();

  const data = overview.data;
  const noAssignments = data !== undefined && data.assignmentCount === 0;
  const quotaInfo = quotaSummary(quota.data?.quotas, quota.isError, quota.isPending);
  const weak = data ? weakTagsTop(data.weakTags) : [];

  return (
    <div className="page-shell overview-page" data-overview-audience="school">
      <PageHeader title="本校概览" icon={<LayoutDashboard size={20} aria-hidden="true" />} summary="作业完成与得分的整体情况" />

      <div className="overview-metrics">
        <Card
          label="作业完成率"
          value={overviewValue(overview, (d) => rateValue(d.completionRate))}
          to="/reports"
          hint={data ? `已交 ${data.submittedCount} / 应交 ${data.assignedCount}` : undefined}
        />
        <Card
          label="平均得分率"
          value={overviewValue(overview, (d) => rateValue(d.averageRate))}
          to="/reports"
          hint={data ? `已批改 ${data.gradedCount} 份` : undefined}
        />
        <Card
          label="作业数"
          value={overviewValue(overview, (d) => <CountUp value={d.assignmentCount} />)}
          to="/reports"
          hint={noAssignments ? "本校还没有布置过作业" : undefined}
        />
        <Card
          label="在用成员"
          value={members.isError ? "读取失败" : members.isPending || !members.data ? "—" : <CountUp value={members.data.pagination.total} />}
          to="/users"
          hint="教师与学校管理员"
        />
        <Card label="模型额度" value={quotaInfo.value} to="/quotas" hint={quotaInfo.hint} tone={quotaInfo.warn ? "warn" : undefined} />
      </div>

      <section className="overview-panel" aria-label="薄弱知识点">
        <h2>薄弱知识点</h2>
        {overview.isError ? (
          <SchoolLoadError title="概览读取失败" onRetry={() => void overview.refetch()} />
        ) : weak.length === 0 ? (
          <p className="muted">{NO_DATA}</p>
        ) : (
          <ol className="overview-weak">
            {weak.map((tag) => (
              <li key={tag.tag}>
                <span>{tag.tag}</span>
                <b>{formatPercent(tag.rate)}</b>
              </li>
            ))}
          </ol>
        )}
      </section>

      <nav className="overview-shortcuts" aria-label="快捷入口">
        {SHORTCUTS.map(({ to, label, icon: Icon }) => (
          <Link key={to} className="btn" to={to}>
            <Icon size={14} aria-hidden="true" /> {label}
          </Link>
        ))}
      </nav>
    </div>
  );
}
