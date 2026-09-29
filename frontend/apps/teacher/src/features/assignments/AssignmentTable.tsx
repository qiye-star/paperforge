/**
 * 作业列表的一组表格（进行中 / 已关闭，docs/plan/13 Task 14）。纯展示：数据与关闭 / 重新开放的动作由 `AssignmentsPage` 注入。
 *
 * - 「待复核」> 0 用朱红红圈——这是「需要老师处理」（决策 46）；= 0 显示中性的「0」。口径只认 `counts.toReview`（R31）。
 * - 「提交」= 已交 / 应交（`assignmentModel.submittedCount` / `assignedCount`）。
 * - 作业码可复制（复制结果走 Toast）；码下面的小开关控制学生能否凭码自己领这份作业（关了新学生领不到，已领到的不受影响）。
 * - 关闭状态的作业**不做**任何反向限制：「进入批改」照常可点（R13：关闭后仍可发布，发布按钮在批改台）。
 */
import { Copy } from "lucide-react";
import { Link } from "react-router";
import type { AssignmentSummary } from "@jianti/api-client";

import { ANSWER_MODE_LABELS, assignedCount, formatDueAt, submittedCount } from "./assignmentModel";

export interface AssignmentTableProps {
  title: string;
  items: readonly AssignmentSummary[];
  onCopyCode: (code: string) => void;
  onToggleJoinCode: (assignment: AssignmentSummary) => void;
  onToggleStatus: (assignment: AssignmentSummary) => void;
}

export function AssignmentTable({ title, items, onCopyCode, onToggleJoinCode, onToggleStatus }: AssignmentTableProps) {
  const headingId = `assignment-group-${title}`;
  return (
    <section className="card assignment-group" aria-labelledby={headingId}>
      <h2 id={headingId} className="assignment-group-title">
        {title}
        <span className="assignment-group-count">{items.length}</span>
      </h2>
      <div className="assignment-table-scroll">
        <table className="assignment-table">
          <thead>
            <tr>
              <th scope="col">标题</th>
              <th scope="col">班级</th>
              <th scope="col">作答方式</th>
              <th scope="col">截止</th>
              <th scope="col">作业码</th>
              <th scope="col" className="num">提交</th>
              <th scope="col" className="num">待复核</th>
              <th scope="col" className="actions">操作</th>
            </tr>
          </thead>
          <tbody>
            {items.map((assignment) => {
              const toReview = assignment.counts.toReview;
              const closed = assignment.status === "closed";
              return (
                <tr key={assignment.id} className="assignment-row" data-assignment-id={assignment.id}>
                  <td className="assignment-title">
                    <Link to={`/assignments/${encodeURIComponent(assignment.id)}`}>{assignment.title}</Link>
                    {assignment.status === "draft" && <span className="tag">草稿</span>}
                  </td>
                  <td className="assignment-classes">{assignment.classes.map((klass) => klass.name).join("、") || "—"}</td>
                  <td>{ANSWER_MODE_LABELS[assignment.answerMode]}</td>
                  <td className="assignment-due">{formatDueAt(assignment.dueAt)}</td>
                  <td>
                    <span className="assignment-code">
                      <code>{assignment.code}</code>
                      <button
                        type="button"
                        className="ui-icon-btn assignment-copy"
                        aria-label={`复制作业码 ${assignment.code}`}
                        title="复制作业码"
                        onClick={() => onCopyCode(assignment.code)}
                      >
                        <Copy size={14} aria-hidden="true" />
                      </button>
                    </span>
                    <button
                      type="button"
                      className={assignment.joinCodeEnabled ? "assignment-join is-on" : "assignment-join"}
                      role="switch"
                      aria-checked={assignment.joinCodeEnabled}
                      data-join-toggle
                      onClick={() => onToggleJoinCode(assignment)}
                    >
                      {assignment.joinCodeEnabled ? "学生可凭码领取 · 点此关闭" : "凭码领取已关闭 · 点此开启"}
                    </button>
                  </td>
                  <td className="num assignment-submitted">
                    {submittedCount(assignment.counts)} / {assignedCount(assignment.counts)}
                  </td>
                  <td className="num">
                    {toReview > 0 ? (
                      <span className="assignment-review-count is-attention" aria-label={`待复核 ${toReview} 份`}>
                        {toReview}
                      </span>
                    ) : (
                      <span className="assignment-review-count">0</span>
                    )}
                  </td>
                  <td className="actions">
                    <div className="assignment-actions">
                    <Link className="btn btn-sm assignment-open" to={`/assignments/${encodeURIComponent(assignment.id)}`}>
                      进入批改
                    </Link>
                    <button type="button" className="btn btn-sm assignment-toggle" onClick={() => onToggleStatus(assignment)}>
                      {closed ? "重新开放" : "关闭"}
                    </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
