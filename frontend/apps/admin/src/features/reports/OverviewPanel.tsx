/**
 * 总览：KPI 卡、分数分布柱图、最薄弱知识点，以及全校作业列表（分页）。
 * 完成率 / 平均得分率在没有数据时是 null，一律写「暂无数据」，不显示 0%。
 */
import { useMemo, useState } from "react";
import { BookCheck, ClipboardList, Percent, Target } from "lucide-react";

import {
  useSchoolAssignments,
  useSchoolReportOverview,
  type SchoolAssignment,
  type SchoolReportRange,
} from "@jianti/api-client";
import { DataTable, Pager, SkeletonRows, type DataTableColumn } from "@jianti/ui";

import { BillingMetrics, type BillingMetric } from "../billing/BillingMetrics";
import { QueryErrorBar } from "../../components/QueryErrorBar";
import { beijingDateTimeLabel } from "../billing/format";
import { DistributionChart } from "./DistributionChart";
import { NO_DATA_TEXT, rateText } from "./reportsModel";

const ASSIGNMENT_PAGE_SIZE = 10;

function assignmentColumns(): DataTableColumn<SchoolAssignment>[] {
  return [
    {
      key: "title",
      header: "作业",
      render: (row) => (
        <span className="report-cell-main">
          <b>{row.title}</b>
          <small>{row.classes.map((item) => item.name).join("、") || "未指定班级"}</small>
        </span>
      ),
    },
    { key: "teacher", header: "布置教师", nowrap: true, render: (row) => row.teacher?.name ?? "—" },
    {
      key: "submitted",
      header: "已交 / 布置",
      align: "numeric",
      render: (row) => `${row.submittedCount} / ${row.assignedCount}`,
    },
    { key: "graded", header: "已批改", align: "numeric", render: (row) => row.gradedCount },
    {
      key: "completion",
      header: "完成率",
      align: "numeric",
      render: (row) =>
        row.completionRate === null ? <span className="muted">{NO_DATA_TEXT}</span> : rateText(row.completionRate, 0),
    },
    { key: "created", header: "布置时间", nowrap: true, render: (row) => beijingDateTimeLabel(row.createdAt) },
  ];
}

export function OverviewPanel({ range }: { range: SchoolReportRange }) {
  const [page, setPage] = useState(1);
  const overview = useSchoolReportOverview(range);
  const assignments = useSchoolAssignments({ page, pageSize: ASSIGNMENT_PAGE_SIZE, ...range });
  const data = overview.data;
  const pagination = assignments.data?.pagination;
  const columns = useMemo(assignmentColumns, []);

  const metrics = useMemo<BillingMetric[]>(() => {
    if (!data) return [];
    return [
      { key: "assignments", icon: <ClipboardList size={18} />, label: "作业数", value: String(data.assignmentCount), detail: "所选期间内布置的作业" },
      {
        key: "completion",
        icon: <BookCheck size={18} />,
        label: "完成率",
        value: rateText(data.completionRate, 1),
        detail: data.assignedCount > 0 ? `已交 ${data.submittedCount} / 应交 ${data.assignedCount} 份` : "还没有布置给学生",
      },
      {
        key: "average",
        icon: <Percent size={18} />,
        label: "平均得分率",
        value: rateText(data.averageRate, 1),
        detail: data.gradedCount > 0 ? `按 ${data.gradedCount} 份已批改提交的得分汇总` : "还没有已批改的提交",
      },
      { key: "graded", icon: <Target size={18} />, label: "已批改", value: String(data.gradedCount), detail: "已评阅或已发布的提交" },
    ];
  }, [data]);

  return (
    <div className="report-stack">
      {overview.isError ? (
        <QueryErrorBar error={overview.error} what="总览报表" onRetry={() => void overview.refetch()} />
      ) : overview.isPending ? (
        <SkeletonRows rows={3} variant="question" label="正在读取总览" />
      ) : data ? (
        <>
          <BillingMetrics metrics={metrics} />
          <div className="report-columns">
            <section className="card report-section" aria-label="分数分布">
              <div className="report-section-head">
                <h2>分数分布</h2>
                <p>已批改提交按得分率分档的份数；分档由服务端划分。</p>
              </div>
              <DistributionChart buckets={data.distribution} label="全校得分率分布柱图" />
            </section>
            <section className="card report-section" aria-label="最薄弱知识点">
              <div className="report-section-head">
                <h2>最薄弱知识点</h2>
                <p>按全校得分率从低到高，最多列 10 个。</p>
              </div>
              {data.weakTags.length === 0 ? (
                <p className="report-empty-line">{NO_DATA_TEXT}：作业里还没有带知识点标签且已批改的题。</p>
              ) : (
                <ol className="report-weak-list">
                  {data.weakTags.map((item) => (
                    <li key={item.tag} data-weak-tag={item.tag}>
                      <span className="report-weak-name">{item.tag}</span>
                      <span className="report-weak-track" aria-hidden="true">
                        <i style={{ width: item.rate === null ? "0%" : `${Math.round(Math.min(Math.max(item.rate, 0), 1) * 100)}%` }} />
                      </span>
                      <span className="report-weak-rate">
                        {rateText(item.rate, 0)}
                        {item.rate !== null ? <small>{`得 ${item.earned} / 满 ${item.maximum}`}</small> : null}
                      </span>
                    </li>
                  ))}
                </ol>
              )}
            </section>
          </div>
        </>
      ) : null}

      <section className="card report-section" aria-label="全校作业">
        <div className="report-section-head">
          <h2>全校作业</h2>
          <p>{pagination ? `共 ${pagination.total} 份作业` : "所选期间内全校教师布置的作业。"}</p>
        </div>
        {assignments.isError ? (
          <QueryErrorBar error={assignments.error} what="作业列表" onRetry={() => void assignments.refetch()} />
        ) : (
          <>
            <DataTable
              label="全校作业列表"
              columns={columns}
              rows={assignments.data?.items ?? []}
              rowKey={(row) => row.id}
              loading={assignments.isPending}
              loadingLabel="正在读取作业…"
              stale={assignments.isPlaceholderData}
              minWidth="720px"
              empty={{ title: "所选期间没有作业", description: "教师布置作业后会在这里出现。" }}
            />
            {pagination && pagination.pageCount > 1 ? (
              <Pager page={page} pageCount={pagination.pageCount} onPageChange={setPage} disabled={assignments.isPlaceholderData} label="作业列表分页" />
            ) : null}
          </>
        )}
      </section>
    </div>
  );
}
