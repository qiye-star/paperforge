/**
 * 班级：完成率、平均得分率与分数分布的对照表（每班一行）。
 * 没有数据（没布置 / 没有已批改提交）是 null，显示「暂无数据」，不画 0% 的条。
 */
import { useMemo } from "react";

import {
  useSchoolReportClasses,
  type DistributionBucket,
  type SchoolClassReport,
  type SchoolReportRange,
} from "@jianti/api-client";
import { DataTable, type DataTableColumn } from "@jianti/ui";

import { QueryErrorBar } from "../../components/QueryErrorBar";
import { distributionData, distributionIsEmpty, NO_DATA_TEXT, rateText } from "./reportsModel";

function RateBar({ rate, label }: { rate: number | null; label: string }) {
  if (rate === null) return <span className="muted report-null">{NO_DATA_TEXT}</span>;
  const width = Math.round(Math.min(Math.max(rate, 0), 1) * 100);
  return (
    <span className="report-ratebar" role="img" aria-label={`${label} ${rateText(rate, 1)}`}>
      <span className="report-ratebar-track" aria-hidden="true">
        <i style={{ width: `${width}%` }} />
      </span>
      <span className="report-ratebar-num">{rateText(rate, 1)}</span>
    </span>
  );
}

function MiniDistribution({ buckets }: { buckets: readonly DistributionBucket[] }) {
  if (distributionIsEmpty(buckets)) return <span className="muted report-null">{NO_DATA_TEXT}</span>;
  const data = distributionData(buckets);
  const max = Math.max(...data.map((datum) => datum.count), 1);
  return (
    <span className="report-mini-dist" role="img" aria-label={data.map((datum) => `${datum.label} ${datum.count} 份`).join("，")}>
      {data.map((datum) => (
        <span key={datum.label} className="report-mini-col" title={`${datum.label}：${datum.count} 份`}>
          <i style={{ height: `${Math.max(datum.count > 0 ? 8 : 0, Math.round((datum.count / max) * 100))}%` }} />
          <small>{datum.label}</small>
        </span>
      ))}
    </span>
  );
}

function classColumns(): DataTableColumn<SchoolClassReport>[] {
  return [
    {
      key: "class",
      header: "班级",
      render: (row) => (
        <span className="report-cell-main">
          <b>
            {row.name}
            {row.archived ? <span className="tag line report-archived">已归档</span> : null}
          </b>
          <small>{[row.grade, `${row.studentCount} 名学生`].filter(Boolean).join(" · ")}</small>
        </span>
      ),
    },
    { key: "assignments", header: "作业数", align: "numeric", render: (row) => row.assignmentCount },
    {
      key: "completion",
      header: "完成率",
      width: "200px",
      render: (row) => (
        <span className="report-cell-main">
          <RateBar rate={row.completionRate} label="完成率" />
          {row.assignedCount > 0 ? <small>{`已交 ${row.submittedCount} / 应交 ${row.assignedCount}`}</small> : null}
        </span>
      ),
    },
    {
      key: "average",
      header: "平均得分率",
      width: "200px",
      render: (row) => (
        <span className="report-cell-main">
          <RateBar rate={row.averageRate} label="平均得分率" />
          {row.gradedCount > 0 ? <small>{`${row.gradedCount} 份已批改`}</small> : null}
        </span>
      ),
    },
    { key: "distribution", header: "分数分布", render: (row) => <MiniDistribution buckets={row.distribution} /> },
  ];
}

export function ClassesPanel({ range }: { range: SchoolReportRange }) {
  const query = useSchoolReportClasses(range);
  const columns = useMemo(classColumns, []);
  if (query.isError) return <QueryErrorBar error={query.error} what="班级报表" onRetry={() => void query.refetch()} />;
  return (
    <section className="card report-section" aria-label="各班对照">
      <div className="report-section-head">
        <h2>各班对照</h2>
        <p>完成率 = 已交 / 应交；平均得分率 = 总得分 / 总满分（不是各人得分率的平均）。</p>
      </div>
      <DataTable
        label="班级报表"
        columns={columns}
        rows={query.data?.items ?? []}
        rowKey={(row) => row.classId}
        loading={query.isPending}
        loadingLabel="正在读取班级报表…"
        stale={query.isPlaceholderData}
        minWidth="820px"
        empty={{ title: "还没有班级", description: "在「班级与学生」里创建班级后，这里会按班对照。" }}
      />
    </section>
  );
}
