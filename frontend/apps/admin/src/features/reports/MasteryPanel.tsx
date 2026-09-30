/** 知识点掌握：班级选择 + 热力图。班级选项来自班级报表（同一区间，与「班级」页签共用缓存）。 */
import { useMemo, useState } from "react";

import { useSchoolReportClasses, useSchoolReportMastery, type SchoolReportRange } from "@jianti/api-client";
import { EmptyState, Select, SkeletonRows, type SelectOption } from "@jianti/ui";

import { QueryErrorBar } from "../../components/QueryErrorBar";
import { Heatmap } from "./Heatmap";

const ALL_CLASSES = "";

export function MasteryPanel({ range }: { range: SchoolReportRange }) {
  const [classId, setClassId] = useState(ALL_CLASSES);
  const classes = useSchoolReportClasses(range);
  const query = useSchoolReportMastery({ ...range, ...(classId ? { classId } : {}) });
  const data = query.data;

  const options: SelectOption[] = useMemo(
    () => [
      { value: ALL_CLASSES, label: "全部班级" },
      ...(classes.data?.items ?? []).map((item) => ({ value: item.classId, label: item.archived ? `${item.name}（已归档）` : item.name })),
    ],
    [classes.data],
  );

  return (
    <section className="card report-section" aria-label="知识点掌握">
      <div className="report-section-head report-section-head-row">
        <div>
          <h2>知识点掌握</h2>
          <p>每格是该班在该知识点上的得分率（总得分 / 总满分）；知识点按全校得分率从低到高排列，最薄弱的在最左。</p>
        </div>
        <Select variant="sm" ariaLabel="选择班级" value={classId} options={options} searchable="搜索班级" onChange={setClassId} />
      </div>
      {query.isError ? (
        <QueryErrorBar error={query.error} what="掌握矩阵" onRetry={() => void query.refetch()} />
      ) : query.isPending ? (
        <SkeletonRows rows={4} variant="question" label="正在读取掌握矩阵" />
      ) : data && data.rows.length > 0 && data.tags.length > 0 ? (
        <Heatmap mastery={data} />
      ) : (
        <EmptyState
          title="暂无数据"
          description={
            data && data.rows.length === 0
              ? "还没有班级。"
              : "所选期间的作业里还没有带知识点标签且已批改的题，批改后这里会出现热力图。"
          }
        />
      )}
    </section>
  );
}
