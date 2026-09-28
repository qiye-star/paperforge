/**
 * `/results`：已出分的作业列表（学生端设计稿「成绩」导航项）。数据来自 `useMyAssignments()` 里
 * `status = published` 的那几份；批改中的只在摘要里报个数，不显示任何分数。
 */
import { useMyAssignments } from "@jianti/api-client";
import { EmptyState, SkeletonRows } from "@jianti/ui";
import { Link } from "react-router";

import "./learning.css";
import "./results.css";
import { formatDay, formatScore } from "./resultKind";
import { ScoreRing } from "./ScoreRing";

export function ResultsPage() {
  const query = useMyAssignments();

  if (query.isPending) {
    return (
      <div className="sl-page">
        <SkeletonRows rows={4} variant="doc" label="正在加载成绩" />
      </div>
    );
  }
  if (query.isError) {
    return (
      <div className="sl-page">
        <EmptyState title="成绩没加载出来" description="网络好像不太稳定，稍后刷新一下。" />
      </div>
    );
  }

  const all = query.data;
  const published = all
    .filter((item) => item.status === "published")
    .sort((a, b) => (b.submittedAt ?? "").localeCompare(a.submittedAt ?? ""));
  const grading = all.filter((item) => item.status === "grading").length;

  return (
    <div className="sl-page" data-page="results">
      <div className="sl-head">
        <div>
          <h1>成绩</h1>
          <p className="sl-sum">
            <span className="sl-pip right">
              已出分 <b>{published.length}</b> 份
            </span>
            {grading > 0 ? (
              <span className="sl-pip sky" data-grading-count={grading}>
                还有 <b>{grading}</b> 份老师正在批改
              </span>
            ) : null}
          </p>
        </div>
      </div>

      {published.length === 0 ? (
        <div className="sl-card">
          <EmptyState title="还没有出分的作业" description="老师批改完、发布成绩之后，会出现在这里。" />
        </div>
      ) : (
        <ul className="sl-card sr-list">
          {published.map((item) => {
            const score = item.totalScore ?? 0;
            return (
              <li key={item.submissionId} data-result-row={item.submissionId}>
                <ScoreRing rate={item.maxScore > 0 ? score / item.maxScore : 0} size={56} stroke={11}>
                  <b className="sr-mini-score">{formatScore(item.totalScore)}</b>
                </ScoreRing>
                <div className="sr-list-main">
                  <b>{item.title}</b>
                  <small>
                    满分 {formatScore(item.maxScore)}
                    {item.submittedAt ? ` · ${formatDay(item.submittedAt)}提交` : ""}
                  </small>
                </div>
                <Link className="btn btn-act" to={`/assignments/${encodeURIComponent(item.submissionId)}/result`}>
                  查看结果
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
