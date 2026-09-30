/**
 * 校管「本校概览」（docs/rebuild/14 §3.1）：作业完成率 / 平均得分率 / 作业数 / 薄弱知识点 Top + 成员数 + 配额状态 + 快捷入口。
 * 数据来自 `/school/reports/overview`、`/school/members`、`/usage/quota`，与运营版互不共享数据钩子。
 * 没有数据（接口给 `null`、或尚无作业）一律写「暂无数据」，绝不写成 0。
 */
import { Link } from "react-router";
import { LayoutDashboard } from "lucide-react";

import { useQuotaStatus, useSchoolMembers, useSchoolOverview, type SchoolOverview as SchoolOverviewData } from "@jianti/api-client";
import { PageHeader } from "@jianti/ui";

import { formatPercent, quotaSummary, weakTagsTop, NO_DATA } from "./schoolOverviewModel";

interface CardProps {
  label: string;
  value: string;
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

function overviewValue(query: { isError: boolean; isPending: boolean; data?: SchoolOverviewData }, pick: (data: SchoolOverviewData) => string): string {
  if (query.isError) return "读取失败";
  if (query.isPending || !query.data) return "—";
  return pick(query.data);
}

export function SchoolOverview() {
  const overview = useSchoolOverview();
  const members = useSchoolMembers({ page: 1, pageSize: 1, status: "active" });
  const quota = useQuotaStatus();

  const data = overview.data;
  const noAssignments = data !== undefined && data.assignmentCount === 0;
  const quotaInfo = quotaSummary(quota.data?.quotas, quota.isError, quota.isPending);
  const weak = data ? weakTagsTop(data.weakTags) : [];

  return (
    <div className="overview-page" data-overview-audience="school">
      <PageHeader title="本校概览" icon={<LayoutDashboard size={20} aria-hidden="true" />} summary="作业完成与得分的整体情况" />

      <div className="overview-metrics">
        <Card
          label="作业完成率"
          value={overviewValue(overview, (d) => formatPercent(d.completionRate))}
          to="/reports"
          hint={data ? `已交 ${data.submittedCount} / 应交 ${data.assignedCount}` : undefined}
        />
        <Card
          label="平均得分率"
          value={overviewValue(overview, (d) => formatPercent(d.averageRate))}
          to="/reports"
          hint={data ? `已批改 ${data.gradedCount} 份` : undefined}
        />
        <Card
          label="作业数"
          value={overviewValue(overview, (d) => String(d.assignmentCount))}
          to="/reports"
          hint={noAssignments ? "本校还没有布置过作业" : undefined}
        />
        <Card
          label="在用成员"
          value={members.isError ? "读取失败" : members.isPending || !members.data ? "—" : String(members.data.pagination.total)}
          to="/users"
          hint="教师与学校管理员"
        />
        <Card label="模型额度" value={quotaInfo.value} to="/quotas" hint={quotaInfo.hint} tone={quotaInfo.warn ? "warn" : undefined} />
      </div>

      <section className="overview-panel" aria-label="薄弱知识点">
        <h2>薄弱知识点</h2>
        {overview.isError ? (
          <p className="muted">读取失败，请稍后刷新重试。</p>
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
        <Link className="btn" to="/users">
          教师管理
        </Link>
        <Link className="btn" to="/classes">
          班级与学生
        </Link>
        <Link className="btn" to="/reports">
          作业报表
        </Link>
        <Link className="btn" to="/school-bank">
          校本题库
        </Link>
        <Link className="btn" to="/quotas">
          配额（查看）
        </Link>
      </nav>
    </div>
  );
}
