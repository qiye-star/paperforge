/** 教师使用情况：上传 / 入库题 / 组卷 / 布置作业 / 模型调用与估算费用。未定价的费用是 null，显示「未定价」，不是 0。 */
import { useMemo } from "react";

import { useSchoolReportTeachers, type SchoolReportRange, type SchoolTeacherUsage } from "@jianti/api-client";
import { DataTable, type DataTableColumn } from "@jianti/ui";

import { QueryErrorBar } from "../../components/QueryErrorBar";
import { exactNumber, money } from "../billing/format";

const ROLE_LABELS: Readonly<Record<string, string>> = { teacher: "教师", school_admin: "学校管理员" };

function teacherColumns(): DataTableColumn<SchoolTeacherUsage>[] {
  return [
    {
      key: "teacher",
      header: "教师",
      render: (row) => (
        <span className="report-cell-main">
          <b>{row.name}</b>
          <small>
            {ROLE_LABELS[row.role] ?? row.role}
            {row.status === "active" ? "" : row.status === "disabled" ? " · 已停用" : ` · ${row.status}`}
          </small>
        </span>
      ),
    },
    { key: "uploads", header: "上传试卷", align: "numeric", render: (row) => exactNumber(row.uploadCount) },
    { key: "banked", header: "入库题", align: "numeric", render: (row) => exactNumber(row.bankedQuestionCount) },
    { key: "papers", header: "组卷", align: "numeric", render: (row) => exactNumber(row.paperCount) },
    { key: "assignments", header: "布置作业", align: "numeric", render: (row) => exactNumber(row.assignmentCount) },
    { key: "calls", header: "模型调用", align: "numeric", render: (row) => exactNumber(row.modelCallCount) },
    {
      key: "cost",
      header: "估算费用（CNY）",
      align: "numeric",
      render: (row) =>
        row.modelCostCny === null ? <span className="report-unpriced">{money(null)}</span> : money(row.modelCostCny),
    },
  ];
}

export function TeachersPanel({ range }: { range: SchoolReportRange }) {
  const query = useSchoolReportTeachers(range);
  const columns = useMemo(teacherColumns, []);
  if (query.isError) return <QueryErrorBar error={query.error} what="教师使用情况" onRetry={() => void query.refetch()} />;
  return (
    <section className="card report-section" aria-label="教师使用情况">
      <div className="report-section-head">
        <h2>教师使用情况</h2>
        <p>按所选期间统计每位教师上传、入库、组卷、布置的数量；模型调用没有单价时费用显示「未定价」。</p>
      </div>
      <DataTable
        label="教师使用情况"
        columns={columns}
        rows={query.data?.items ?? []}
        rowKey={(row) => row.userId}
        loading={query.isPending}
        loadingLabel="正在读取教师使用情况…"
        stale={query.isPlaceholderData}
        minWidth="760px"
        empty={{ title: "还没有教师成员", description: "邀请教师加入学校后，这里会显示他们的使用情况。" }}
      />
    </section>
  );
}
